"""The statistics reader (spec 012 US7): claim events, each once per version, into `stats_vN_author` and
`stats_vN_daily` (data-model.md). The runtime only: polling, offsets, the gauges. The rules are in stats/projection.py,
the reader step in stats/reader.py.

`python -m stats.consumer [--version N]` (else `STATS_VERSION`, else 1) reads the log as group `statistics:vN`, from
the earliest offset.
"""

from __future__ import annotations

import argparse
import logging
import os
import signal
import threading
import time
from typing import Any

import psycopg

from stats import metrics
from stats.kafka import TOPIC, kafka_consumer, message_parts
from stats.projection import View
from stats.reader import CONNECT, read_counted

log = logging.getLogger("vaticeno.stats")


def main(argv: list[str] | None = None) -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")
    parser = argparse.ArgumentParser(prog="python -m stats.consumer")
    parser.add_argument("--version", type=int, default=int(os.environ.get("STATS_VERSION", "1")))
    view = View(parser.parse_args(argv).version)
    dsn, brokers = os.environ["DATABASE_URL_STATS"], os.environ["KAFKA_BROKERS"]
    metrics.serve()
    stopping = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stopping.set())  # PID 1 in a pod: stop after the message in hand
    consumer = kafka_consumer(brokers, view)
    consumer.subscribe([TOPIC])
    log.info("stats.started reader=%s", view.reader)
    try:
        run(consumer, lambda: psycopg.connect(dsn, autocommit=True, **CONNECT), view, stopping)
    finally:
        consumer.close()


def run(consumer: Any, connect: Any, view: View, stopping: threading.Event, retry_seconds: float = 5.0) -> None:
    """Message by message in partition order; a database failure re-reads the same message after a pause."""
    from confluent_kafka import TopicPartition

    conn = None
    last_error = ""
    next_gauges = 0.0
    while not stopping.is_set():
        try:
            conn = conn if conn is not None and not conn.closed else connect()
        except psycopg.Error:
            log.exception("stats.database_unreachable")
            conn = None
            stopping.wait(retry_seconds)
            continue
        if time.monotonic() >= next_gauges:
            next_gauges = time.monotonic() + 60
            _refresh_gauges(conn, consumer, view)
        message = consumer.poll(1.0)
        if message is None:
            continue
        if message.error():
            if str(message.error()) != last_error:  # once per kind: a broker outage repeats every poll
                last_error = str(message.error())
                log.warning("stats.kafka_error error=%s", last_error)
            continue
        last_error = ""
        try:
            read_counted(conn, view, *message_parts(message))
        except psycopg.Error:
            # An outage is never a verdict (INIT_SPEC §6.7): the same message again, never skipped.
            log.exception("stats.read_failed offset=%s partition=%s", message.offset(), message.partition())
            consumer.seek(TopicPartition(message.topic(), message.partition(), message.offset()))
            conn.close()
            conn = None
            stopping.wait(retry_seconds)
            continue
        consumer.commit(message=message, asynchronous=True)


def _refresh_gauges(conn: psycopg.Connection, consumer: Any, view: View) -> None:
    """One reader exports the view's counts, the one holding partition 0: KEDA runs up to six, and six copies of
    one count would add up to six times it. A failure costs the gauges, never the reading, and says why."""
    try:
        if any(part.partition == 0 for part in consumer.assignment()):
            metrics.refresh(conn, view)
        else:
            metrics.clear()
    except psycopg.Error:
        log.exception("stats.gauges_failed reader=%s", view.reader)


if __name__ == "__main__":
    main()
