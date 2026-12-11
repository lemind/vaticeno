"""The statistics reader (spec 012 US7): claim events, each once per version, into `stats_vN_author` and
`stats_vN_daily` (data-model.md). Python's half of the shared reader step in `src/events/reader.ts`: one ledger row
per event in the effect's own transaction, and a gap filled from Postgres before the later event.

`python -m stats.consumer [--version N]` (else `STATS_VERSION`, else 1) reads the log as group `statistics:vN`, from
the earliest offset.
"""

from __future__ import annotations

import argparse
import json
import logging
import os
import re
import signal
import threading
import time
import uuid
from dataclasses import dataclass
from datetime import UTC, date, datetime
from typing import Any

import psycopg
from psycopg import sql
from psycopg.rows import dict_row

from stats import metrics

log = logging.getLogger("vaticeno.stats")

TOPIC = "claim-events"  # contracts/events.md
OUTCOMES = {"hit": "hits", "miss": "misses", "void": "voids"}  # a verdict's count in `stats_vN_author`
DAILY = {
    "claim.recorded": "recorded",
    "claim.judged": "judged",
    "claim.corrected": "corrected",
    "stake.matched": "stakes_matched",
    "stake.settled": "stakes_settled",
    "stake.paid": "stakes_paid",
    "stake.voided": "stakes_voided",
    "stake.refunded": "stakes_refunded",
    "stake.expired": "stakes_expired",
}  # claim.locked has no column: it is read, ledgered, and changes nothing
TYPE = re.compile(r"^(claim|stake)\.[a-z]+$")


@dataclass(frozen=True)
class View:
    """One version of the statistics: its own ledger name, Kafka group and tables (FR-1207)."""

    version: int

    @property
    def reader(self) -> str:
        return f"statistics:v{self.version}"

    @property
    def author(self) -> sql.Identifier:
        return sql.Identifier(f"stats_v{self.version}_author")

    @property
    def daily(self) -> sql.Identifier:
        return sql.Identifier(f"stats_v{self.version}_daily")


@dataclass(frozen=True)
class Event:
    id: str
    claim_id: str
    seq: int
    type: str
    occurred_at: datetime | None
    observed_at: datetime
    facts: dict[str, Any]

    @property
    def day(self) -> date:
        # A chain state whose time the chain does not keep counts on the day it was observed (data-model.md).
        return (self.occurred_at or self.observed_at).astimezone(UTC).date()


@dataclass(frozen=True)
class Read:
    outcome: str  # applied, duplicate or rejected
    rejects: int  # events this read ledgered as rejected, gap rows included
    observed_at: datetime | None = None  # the applied event's, for its age


def parse(envelope: Any) -> Event | None:
    """The envelope check (contracts/events.md): None when it fails, never a guess. Unknown fields are ignored."""
    try:
        if not isinstance(envelope, dict) or not isinstance(envelope.get("facts"), dict):
            return None
        seq, version = envelope["seq"], envelope["schemaVersion"]
        if type(seq) is not int or seq < 1 or type(version) is not int or version < 1:
            return None
        if not isinstance(envelope["type"], str) or not TYPE.match(envelope["type"]):
            return None
        if envelope["origin"] not in ("db", "chain"):
            return None
        occurred = envelope["occurredAt"]
        event = Event(
            id=str(uuid.UUID(envelope["id"])),
            claim_id=str(uuid.UUID(envelope["claimId"])),
            seq=seq,
            type=envelope["type"],
            occurred_at=None if occurred is None else _instant(occurred),
            observed_at=_instant(envelope["observedAt"]),
            facts=envelope["facts"],
        )
    except (AttributeError, KeyError, TypeError, ValueError):  # e.g. a number where the id's text belongs
        return None
    return event if _facts_readable(event) else None


def _instant(value: Any) -> datetime:
    moment = datetime.fromisoformat(value) if isinstance(value, str) else value
    if not isinstance(moment, datetime) or moment.tzinfo is None:
        raise ValueError("an instant needs its offset")
    return moment


def _facts_readable(event: Event) -> bool:
    """Only the facts this view counts by: an author and an outcome, where it needs them."""
    facts = event.facts
    if event.type == "claim.judged":
        return isinstance(facts.get("authorXUserId"), str) and _outcome(facts.get("outcome"))
    if event.type == "claim.corrected":
        return (isinstance(facts.get("authorXUserId"), str) and _outcome(facts.get("from"))
                and _outcome(facts.get("to")))
    return True


def _outcome(value: Any) -> bool:
    return isinstance(value, str) and value in OUTCOMES  # a list is unhashable: `in` alone would raise


def envelope_of(row: dict) -> dict:
    """An `events` row as the log carries it (`toEnvelope` in src/events/envelope.ts)."""
    return {
        "id": str(row["id"]), "claimId": str(row["claim_id"]), "seq": row["seq"], "type": row["type"],
        "schemaVersion": row["schema_version"], "origin": row["origin"], "occurredAt": row["occurred_at"],
        "observedAt": row["observed_at"], "facts": row["facts"],
    }


def apply(conn: psycopg.Connection, view: View, event: Event) -> None:
    """The effect: the event's day count, and for a verdict or a correction its author's counts."""
    column = DAILY.get(event.type)
    if column:
        _add(conn, view.daily, "day", event.day, {column: 1})
    if event.type == "claim.judged":
        _add(conn, view.author, "author_x_user_id", event.facts["authorXUserId"],
             {OUTCOMES[event.facts["outcome"]]: 1}, stamped=True)
    elif event.type == "claim.corrected":
        before, after = OUTCOMES[event.facts["from"]], OUTCOMES[event.facts["to"]]
        changes = {"corrected": 1}
        if before != after:  # a correction moves one count to another
            changes |= {before: -1, after: 1}
        _add(conn, view.author, "author_x_user_id", event.facts["authorXUserId"], changes, stamped=True)


def _add(conn: psycopg.Connection, table: sql.Identifier, key: str, value: Any, changes: dict[str, int],
         stamped: bool = False) -> None:
    conn.execute(sql.SQL("insert into {} ({}) values (%s) on conflict do nothing").format(
        table, sql.Identifier(key)), (value,))
    sets = [sql.SQL("{0} = {0} + %s").format(sql.Identifier(column)) for column in changes]
    if stamped:
        sets.append(sql.SQL("updated_at = now()"))
    conn.execute(sql.SQL("update {} set {} where {} = %s").format(table, sql.SQL(", ").join(sets),
                 sql.Identifier(key)), (*changes.values(), value))


def read(conn: psycopg.Connection, view: View, body: Any, event_id: str | None = None) -> Read:
    """One message: `body` is the envelope (decoded JSON, or None when it was not JSON); `event_id` the header."""
    event = parse(body)
    if event is None:
        _log_rejected(view, event_id)
    target = (event.id, event.claim_id, event.seq) if event else _event_row(conn, event_id)
    if target is None:  # an unreadable body with no row behind it cannot be ledgered at all
        return Read("rejected", 1)
    target_id, claim_id, seq = target
    rejects = 0
    with conn.transaction():
        # One claim at a time per reader, so two copies of a redelivered event cannot both pass the ledger check.
        conn.execute("select pg_advisory_xact_lock(hashtext(%s))", (f"reader:{view.reader}:{claim_id}",))
        if _ledgered(conn, view, target_id):
            return Read("duplicate" if event else "rejected", 0)
        last = conn.execute("""select coalesce(max(seq), 0) from processed_events where reader = %s
            and claim_id = %s""", (view.reader, claim_id)).fetchone()[0]
        # The gap below this event, even a rejected one, so a reject never carries the reader past unread events.
        with conn.cursor(row_factory=dict_row) as cursor:
            missing = cursor.execute("""select * from events where claim_id = %s and seq > %s and seq < %s
                order by seq""", (claim_id, last, seq)).fetchall()
        for row in missing:
            earlier = parse(envelope_of(row))
            if earlier is None:
                _log_rejected(view, str(row["id"]))
                _ledger(conn, view, str(row["id"]), claim_id, row["seq"], "rejected")
                rejects += 1
                continue
            apply(conn, view, earlier)
            _ledger(conn, view, earlier.id, claim_id, earlier.seq, "applied")
        if event is None:
            # Never guessed at: ledgered as rejected, so the claim's next event is not held behind it.
            _ledger(conn, view, target_id, claim_id, seq, "rejected")
            return Read("rejected", rejects + 1)
        apply(conn, view, event)
        _ledger(conn, view, event.id, claim_id, seq, "applied")
    return Read("applied", rejects, event.observed_at)


def _event_row(conn: psycopg.Connection, event_id: str | None) -> tuple[str, str, int] | None:
    try:
        uuid.UUID(event_id or "")
    except ValueError:
        return None
    row = conn.execute("select id::text, claim_id::text, seq from events where id = %s", (event_id,)).fetchone()
    return (row[0], row[1], row[2]) if row else None


def _ledgered(conn: psycopg.Connection, view: View, event_id: str) -> bool:
    return conn.execute("select 1 from processed_events where reader = %s and event_id = %s",
                        (view.reader, event_id)).fetchone() is not None


def _ledger(conn: psycopg.Connection, view: View, event_id: str, claim_id: str, seq: int, outcome: str) -> None:
    conn.execute("""insert into processed_events (reader, event_id, claim_id, seq, outcome)
        values (%s, %s, %s, %s, %s) on conflict do nothing""", (view.reader, event_id, claim_id, seq, outcome))


def _log_rejected(view: View, event_id: str | None) -> None:
    log.error("events.envelope_rejected reader=%s event_id=%s", view.reader, event_id)


def read_counted(conn: psycopg.Connection, view: View, body: Any, event_id: str | None = None) -> Read:
    """`read`, with the reader metrics the Node readers keep (src/web/metrics.ts), counted once committed."""
    started = time.perf_counter()
    try:
        done = read(conn, view, body, event_id)
    except Exception:
        metrics.MESSAGES.labels(view.reader, "failed").inc()
        raise
    finally:
        metrics.DURATION.labels(view.reader).observe(time.perf_counter() - started)
    if done.rejects:
        metrics.REJECTED.labels(view.reader).inc(done.rejects)
    metrics.MESSAGES.labels(view.reader, done.outcome).inc()
    if done.observed_at:  # applied only: a duplicate re-sent by a replay is old by design, not lag
        metrics.AGE.labels(view.reader).observe((datetime.now(UTC) - done.observed_at).total_seconds())
    return done


def message_parts(message: Any) -> tuple[Any, str | None]:
    """A log message's envelope (None when not JSON) and its `event-id` header."""
    headers = dict(message.headers() or [])
    event_id = headers.get("event-id")
    try:
        body = json.loads(message.value())
    except (TypeError, ValueError):
        body = None
    return body, event_id.decode() if isinstance(event_id, bytes) else event_id


def kafka_consumer(brokers: str, view: View) -> Any:
    """The view's own group, from the earliest offset (a new version skips nothing); offsets committed after the
    effect, so a crash re-reads and the ledger absorbs it."""
    from confluent_kafka import Consumer

    return Consumer({"bootstrap.servers": brokers, "group.id": view.reader, "auto.offset.reset": "earliest",
                     "enable.auto.commit": False})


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
        run(consumer, lambda: psycopg.connect(dsn, autocommit=True), view, stopping)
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
