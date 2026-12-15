"""The statistics view's rules (spec 012 US7, data-model.md): what an envelope must hold to be read, and what each
event adds to `stats_vN_author` and `stats_vN_daily`. Used by the reader step (stats/reader.py) for both the live
consumer and a rebuild.
"""

from __future__ import annotations

import re
import uuid
from dataclasses import dataclass
from datetime import UTC, date, datetime
from typing import Any

import psycopg
from psycopg import sql

READ_VERSIONS = frozenset({1})  # the envelope versions these rules read (src/events/envelope.ts READ_VERSIONS)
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
# The same text forms Node's zod accepts (src/events/envelope.ts), so both runtimes read and reject alike.
TYPE = re.compile(r"[a-z]+\.[a-z_]+")
UUID = re.compile(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}"
                  r"|00000000-0000-0000-0000-000000000000|ffffffff-ffff-ffff-ffff-ffffffffffff")
INSTANT = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})")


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


def parse(envelope: Any) -> Event | None:
    """The envelope check (contracts/events.md): None when it fails, never a guess. Unknown fields are ignored."""
    try:
        if not isinstance(envelope, dict) or not isinstance(envelope.get("facts"), dict):
            return None
        seq, version = envelope["seq"], envelope["schemaVersion"]
        # Only the versions these rules read: any other is rejected, never read by them (contracts/events.md).
        if type(seq) is not int or seq < 1 or type(version) is not int or version not in READ_VERSIONS:
            return None
        if not isinstance(envelope["type"], str) or not TYPE.fullmatch(envelope["type"]):
            return None
        if not all(isinstance(envelope[k], str) and UUID.fullmatch(envelope[k]) for k in ("id", "claimId")):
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
    if isinstance(value, str) and not INSTANT.fullmatch(value):
        raise ValueError("not an ISO instant with its offset")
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
