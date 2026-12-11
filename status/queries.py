"""One function per block the page shows (003 FR-001).

Read-only by construction: every statement here is a SELECT, run as `status_ro`, which has no other
right (003 FR-003, deploy/status-role.md). Nothing in this module writes, retries or calls out.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path

from psycopg import Connection
from psycopg.rows import dict_row

# The per-claim AI ceiling, mirrored from src/llm/prices.ts (CLAIM_BUDGET_USD). Shown as the line spend
# is measured against; the TypeScript side is the one that enforces it.
CLAIM_BUDGET_USD = 0.30


@dataclass(frozen=True)
class Job:
    job: str
    last_ok_at: datetime | None
    last_finished_at: datetime | None
    last_outcome: str | None
    last_error_tag: str | None
    last_locked_at: datetime | None
    consecutive_failures: int
    stale_after_seconds: int

    @property
    def age_seconds(self) -> float | None:
        """How long since this job last finished a run successfully."""
        if self.last_ok_at is None:
            return None
        return (datetime.now(UTC) - self.last_ok_at).total_seconds()

    @property
    def state(self) -> str:
        """NEVER_RUN, STALE, FAILING or OK — the job's own window decides late (003 SC-002)."""
        age = self.age_seconds
        if age is None:
            return "NEVER_RUN"
        if age > self.stale_after_seconds:
            return "STALE"
        if self.last_outcome == "failed":
            return "FAILING"
        return "OK"

    @property
    def healthy(self) -> bool:
        return self.state == "OK"


def jobs(conn: Connection) -> list[Job]:
    rows = _rows(
        conn,
        """
        select job, last_ok_at, last_finished_at, last_outcome, last_error_tag, last_locked_at,
               consecutive_failures, stale_after_seconds
        from job_state order by job
        """,
    )
    return [Job(**row) for row in rows]


def claim_counts(conn: Connection) -> dict[str, int]:
    rows = _rows(conn, "select status, count(*)::int as n from claims group by status")
    return {row["status"]: row["n"] for row in rows}


def verdict_counts(conn: Connection) -> dict[str, int]:
    rows = _rows(
        conn,
        """
        select coalesce(outcome, 'undecided') as outcome, count(*)::int as n
        from published_verdicts group by 1
        """,
    )
    return {row["outcome"]: row["n"] for row in rows}


@dataclass(frozen=True)
class Spend:
    claims: int
    mean_usd: float
    worst_usd: float
    over_budget: int
    ceiling_usd: float = CLAIM_BUDGET_USD


def spend(conn: Connection) -> Spend:
    """Cost per resolved claim against the ceiling. One row per claim, so a claim with many calls
    counts once — joining the tables instead multiplies rows and inflates the total."""
    row = _rows(
        conn,
        """
        with per_claim as (
          select claim_id, sum(usd_cost) as usd from cost_events where claim_id is not null group by claim_id
        )
        select count(*)::int as claims,
               coalesce(avg(usd), 0)::float as mean_usd,
               coalesce(max(usd), 0)::float as worst_usd,
               count(*) filter (where usd > %s)::int as over_budget
        from per_claim
        """,
        (CLAIM_BUDGET_USD,),
    )[0]
    return Spend(**row)


def feed_state(conn: Connection) -> dict[str, int]:
    """Today's own-feed posts by status: `dry_run` means the picks were recorded and nothing posted."""
    rows = _rows(
        conn,
        "select status, count(*)::int as n from feed_posts where day = current_date group by status",
    )
    return {row["status"]: row["n"] for row in rows}


@dataclass(frozen=True)
class NetworkHealth:
    """One network's row as its settlement worker last wrote it (003 FR-022c); the page reads no chain itself."""

    network: str
    oracle_gas_wei: int
    escrow_usdc: int
    owed_usdc: int
    backlog: int
    oldest_backlog_at: datetime | None
    last_settled_at: datetime | None
    read_at: datetime

    @property
    def underfunded(self) -> bool:
        return self.escrow_usdc < self.owed_usdc

    @property
    def on_tron(self) -> bool:
        """Tron's markets (spec 007): the oracle's balance is TRX in sun, not ETH in wei."""
        return self.network.split("-")[0] in ("3448148188", "728126428")

    def unread(self, now: datetime) -> bool:
        """The worker writes the row every minute; five without one means it is not reading that chain."""
        return now - self.read_at > timedelta(minutes=5)


def network_health(conn: Connection) -> list[NetworkHealth]:
    rows = _rows(conn, "select * from network_health order by network")
    return [NetworkHealth(**{**row, **{k: int(row[k]) for k in ("oracle_gas_wei", "escrow_usdc", "owed_usdc")}})
            for row in rows]


def dead_letters(conn: Connection) -> int:
    """Repost tasks dead-lettered (spec 012 US5): each needs a person to read it (contracts/events.md)."""
    return _rows(conn, "select count(*)::int as n from task_attempts where dead_at is not null")[0]["n"]


def settlement_queue(conn: Connection) -> dict[str, int]:
    """The settlement outbox by state (003 FR-029): `held` and `failed` need a person, the rest move alone."""
    rows = _rows(conn, "select state, count(*)::int as n from settlement_outbox group by state")
    return {row["state"]: row["n"] for row in rows}


@dataclass(frozen=True)
class Backlog:
    waiting: int
    oldest_at: datetime | None

    @property
    def oldest_age_hours(self) -> float | None:
        if self.oldest_at is None:
            return None
        return (datetime.now(UTC) - self.oldest_at).total_seconds() / 3600


def review_backlog(conn: Connection) -> Backlog:
    """Verdicts a human must decide, with the oldest one's age (003 US1 scenario 4)."""
    row = _rows(
        conn,
        """
        select count(*)::int as waiting, min(decided_at) as oldest_at
        from resolutions where review_status = 'needs_human'
        """,
    )[0]
    return Backlog(**row)


@dataclass(frozen=True)
class Finding:
    slug: str
    published_outcome: str
    recheck_outcome: str | None
    kind: str
    found_at: datetime

    @property
    def age_days(self) -> float:
        return (datetime.now(UTC) - self.found_at).total_seconds() / 86400


def open_findings(conn: Connection) -> list[Finding]:
    """Published verdicts the recheck decides differently and nobody has corrected, oldest first.
    They outlive the recheck's seven-day window, which is the point of recording them (003 FR-007a)."""
    rows = _rows(
        conn,
        """
        select c.slug, f.published_outcome, f.recheck_outcome, f.kind, f.found_at
        from recheck_findings f join claims c on c.id = f.claim_id
        where f.cleared_at is null order by f.found_at
        """,
    )
    return [Finding(**row) for row in rows]


SHADOW_COUNT_SQL = (Path(__file__).parent / "shadow_count.sql").read_text()
# SC-005: the fast path stays off below this many eligible events with no wrong one (owner, 2026-10-22).
GO_LIVE_EVENTS = 1000


@dataclass(frozen=True)
class ShadowCount:
    model: str  # the local model and the gate version: a change to either starts the count again
    shadow_claims: int
    failed: int
    would_finalise: int
    to_confirm: int
    eligible_events: int
    wrong_events: int
    go_live_events: int = GO_LIVE_EVENTS


def shadow_count(conn: Connection) -> list[ShadowCount]:
    """The local verifier's go-live count, per frozen candidate (003 SC-005, T349a)."""
    return [ShadowCount(**row) for row in _rows(conn, SHADOW_COUNT_SQL)]


def _rows(conn: Connection, sql: str, params: tuple = ()) -> list[dict]:
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(sql, params)
        return cur.fetchall()
