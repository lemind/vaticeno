"""The shared reader step, Python's half (spec 012 FR-1203; Node's is `src/events/reader.ts`): each event once per
view, in claim order, its ledger row in the effect's own transaction, a gap filled from Postgres before the later event.
"""

from __future__ import annotations

import logging
import time
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

import psycopg
from psycopg.rows import dict_row

from stats import metrics
from stats.projection import View, apply, envelope_of, parse

log = logging.getLogger("vaticeno.stats")

# A database that stops answering fails the connection in about a minute instead of hanging the reader for hours;
# client-side settings only, so a pooler in front never refuses them. Not measured (UNRECONCILED), as settle/lock.py.
CONNECT = {"connect_timeout": 10, "keepalives": 1, "keepalives_idle": 30, "keepalives_interval": 10,
           "keepalives_count": 3, "tcp_user_timeout": 60_000}


@dataclass(frozen=True)
class Read:
    outcome: str  # applied, duplicate or rejected
    rejects: int  # events this read ledgered as rejected, gap rows included
    observed_at: datetime | None = None  # the applied event's, for its age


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
    """`read`, with the reader metrics the Node readers keep (src/observability/metrics.ts), counted once committed."""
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
