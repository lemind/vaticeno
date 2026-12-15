"""Build a statistics version from nothing (spec 012 US7, quickstart step 5): Postgres history to the end, then the log
from its earliest offset (30 days back) to where it stood at the start, the ledger absorbing the overlap. "caught up"
means its group's offsets are committed there, so `STATS_VERSION=<N>` on the reader carries on from them.

`python -m stats.rebuild --version 2`. The version's tables come from its migration. A rerun resumes where the last
stopped: the version's ledger skips what it already counted.
"""

from __future__ import annotations

import argparse
import logging
import os
import sys
import time
from collections import Counter
from typing import Any

import psycopg
from psycopg.rows import dict_row

from stats.kafka import TOPIC, kafka_consumer, message_parts
from stats.projection import View, envelope_of
from stats.reader import CONNECT, read

log = logging.getLogger("vaticeno.stats.rebuild")

PAGE = 1000
IDLE_SECONDS = 120  # no message for this long while partitions remain: the log is unreachable, so fail and retry


def tables_ready(conn: psycopg.Connection, view: View) -> str | None:
    """Why the version cannot be built, or None. Tables with rows are a rebuild resumed: its ledger skips them."""
    for table in (view.author, view.daily):
        name = table.as_string(conn).strip('"')
        if conn.execute("select to_regclass(%s)", (name,)).fetchone()[0] is None:
            return f"{name} does not exist: a version's tables come from its migration"
    return None


def from_postgres(conn: psycopg.Connection, view: View) -> Counter:
    """Every event in Postgres, claim by claim in sequence order, through the reader's own step."""
    outcomes: Counter = Counter()
    after: tuple[str, int] = ("00000000-0000-0000-0000-000000000000", 0)
    while True:
        with conn.cursor(row_factory=dict_row) as cursor:
            rows = cursor.execute("""select * from events where (claim_id, seq) > (%s::uuid, %s)
                order by claim_id, seq limit %s""", (*after, PAGE)).fetchall()
        for row in rows:
            outcomes[read(conn, view, envelope_of(row), str(row["id"])).outcome] += 1
        if len(rows) < PAGE:
            return outcomes
        after = (str(rows[-1]["claim_id"]), rows[-1]["seq"])


def from_log(conn: psycopg.Connection, view: View, consumer: Any) -> Counter:
    """The log from its earliest offset to the end it had at the start, committed to the view's group."""
    from confluent_kafka import OFFSET_BEGINNING, TopicPartition

    partitions = consumer.list_topics(TOPIC, timeout=10).topics[TOPIC].partitions
    ends, left = {}, set()
    for partition in partitions:
        low, high = consumer.get_watermark_offsets(TopicPartition(TOPIC, partition), timeout=10)
        ends[partition] = high
        if high > low:  # a partition whose messages all expired has nothing to read
            left.add(partition)
    consumer.assign([TopicPartition(TOPIC, partition, OFFSET_BEGINNING) for partition in partitions])
    outcomes: Counter = Counter()
    heard = time.monotonic()
    while left:
        message = consumer.poll(5.0)
        if message is None:
            for partition in list(left):
                low, _ = consumer.get_watermark_offsets(TopicPartition(TOPIC, partition), timeout=10)
                if low >= ends[partition]:  # retention took the rest since the start: nothing left to read there
                    left.discard(partition)
            if left and time.monotonic() - heard > IDLE_SECONDS:
                raise RuntimeError(f"no message from the log for {IDLE_SECONDS} s, partitions {sorted(left)} unread")
            continue
        heard = time.monotonic()
        if message.error():
            raise RuntimeError(f"the log failed during the rebuild: {message.error()}")
        # Every message read is read in full and committed, even one past the start's end: the ledger absorbs it.
        outcomes[read(conn, view, *message_parts(message)).outcome] += 1
        consumer.commit(message=message, asynchronous=False)
        partition = message.partition()
        if message.offset() + 1 >= ends[partition]:
            left.discard(partition)
            consumer.pause([TopicPartition(TOPIC, partition)])
    return outcomes


def main(argv: list[str] | None = None) -> int:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    parser = argparse.ArgumentParser(prog="python -m stats.rebuild")
    parser.add_argument("--version", type=int, required=True)
    view = View(parser.parse_args(argv).version)
    if os.environ.get("STATS_VERSION") == str(view.version):
        # Its readers are members of the group: Kafka refuses offsets from outside it, and the readers keep it current.
        print(f"version {view.version} is the one the readers run: rebuild a new version", file=sys.stderr)
        return 1
    with psycopg.connect(os.environ["DATABASE_URL_STATS"], autocommit=True, **CONNECT) as conn:
        problem = tables_ready(conn, view)
        if problem:
            print(problem, file=sys.stderr)
            return 1
        print(f"{view.reader}: Postgres {dict(from_postgres(conn, view))}", flush=True)
        brokers = os.environ.get("KAFKA_BROKERS")
        if brokers:
            consumer = kafka_consumer(brokers, view)
            try:
                print(f"{view.reader}: log {dict(from_log(conn, view, consumer))}", flush=True)
            finally:
                consumer.close()
    print(f"{view.reader}: caught up")
    return 0


if __name__ == "__main__":
    sys.exit(main())
