"""A rebuilt view equals the live one (spec 012 T1249, SC-1208), and a replay changes nothing.

On the run's throwaway database (conftest.py), in one transaction rolled back at the end. Version 1 is built as the
log would feed it, as `stats_rw`, one claim's events out of order; version 2 from nothing by the rebuild. A real
version 2 brings its own migration: here its tables are copies of version 1's shape.
"""

from __future__ import annotations

import json
import uuid
from datetime import UTC, datetime

import psycopg
import pytest
from psycopg.rows import dict_row

from stats import rebuild
from stats.projection import View, envelope_of
from stats.reader import read

V1, V2 = View(1), View(2)


@pytest.fixture
def owner(scratch_db):
    conn = psycopg.connect(scratch_db, connect_timeout=3)  # not autocommit: one transaction, rolled back
    try:
        # Whatever earlier test files left in the shared database goes; truncate is undone by the rollback (T1256h).
        conn.execute("truncate events, event_pending, event_deliveries, processed_events, stats_v1_author,"
                     " stats_v1_daily")
        yield conn
    finally:
        conn.rollback()
        conn.close()


def _claim(owner, author: str) -> str:
    return owner.execute("""
        insert into claims (slug, source_tweet_id, summon_tweet_id, source_version, author_x_user_id, status,
          contract, resolution_method, deadline_at, lock_at)
        values (%s, %s, %s, 'v1', %s, 'draft', '{}', 'model', now(), now()) returning id::text
    """, (uuid.uuid4().hex[:6], str(uuid.uuid4().int)[:12], str(uuid.uuid4().int)[:12], author)).fetchone()[0]


def _event(owner, claim: str, seq: int, kind: str, facts: dict, day: int | None, stake: int | None = None) -> None:
    occurred = None if day is None else datetime(2026, 12, day, 10, tzinfo=UTC)
    if stake is None:
        owner.execute("""insert into events (claim_id, seq, type, origin, facts, occurred_at, observed_at)
            values (%s, %s, %s, 'db', %s, %s, %s)""", (claim, seq, kind, json.dumps(facts), occurred,
                                                       datetime(2026, 12, 9, 12, tzinfo=UTC)))
    else:
        owner.execute("""insert into events (claim_id, seq, type, origin, facts, occurred_at, observed_at, network,
              contract, stake_id, observed_block_number, observed_block_hash)
            values (%s, %s, %s, 'chain', %s, %s, %s, '31337', '0xabc', %s, 1, '0x01')""",
                      (claim, seq, kind, json.dumps(facts), occurred, datetime(2026, 12, 9, 12, tzinfo=UTC), stake))


def _history(owner) -> dict[str, str]:
    """Three claims: a verdict corrected, a void with a refunded stake, and one whose verdict cannot be read."""
    corrected, refunded, unreadable = _claim(owner, "a1"), _claim(owner, "a1"), _claim(owner, "b2")
    judged = {"slug": "s", "authorXUserId": "a1", "decidedBy": "evidence"}
    _event(owner, corrected, 1, "claim.recorded", {"slug": "s", "authorXUserId": "a1"}, 1)
    _event(owner, corrected, 2, "claim.locked", {"slug": "s"}, 1)
    _event(owner, corrected, 3, "claim.judged", {**judged, "outcome": "hit"}, 3)
    _event(owner, corrected, 4, "claim.corrected", {**judged, "from": "hit", "to": "miss", "reasonCode": 1}, 4)
    _event(owner, refunded, 1, "claim.recorded", {"slug": "t", "authorXUserId": "a1"}, 1)
    _event(owner, refunded, 2, "claim.judged", {**judged, "outcome": "void"}, 3)
    stake = {"network": "31337", "stakeId": "1", "derived": True}
    _event(owner, refunded, 3, "stake.matched", stake, None, stake=1)  # no chain time: the day it was observed
    _event(owner, refunded, 4, "stake.settled", stake, 3, stake=1)
    _event(owner, refunded, 5, "stake.refunded", stake, 3, stake=1)
    _event(owner, unreadable, 1, "claim.recorded", {"slug": "u", "authorXUserId": "b2"}, 2)
    _event(owner, unreadable, 2, "claim.judged", {"slug": "u", "authorXUserId": "b2"}, 3)  # no outcome
    _event(owner, unreadable, 3, "claim.locked", {"slug": "u"}, 3)
    return {"corrected": corrected, "refunded": refunded, "unreadable": unreadable}


def _as_sent(row: dict) -> dict:
    """The envelope as a log message carries it: JSON, times as text."""
    return json.loads(json.dumps(envelope_of(row), default=lambda moment: moment.isoformat()))


def _feed(owner, view: View, claims: dict[str, str]) -> list[str]:
    """Every event as the log delivers it, but the corrected claim's last event first: the gap is read from Postgres."""
    with owner.cursor(row_factory=dict_row) as cursor:
        rows = cursor.execute("select * from events order by pos").fetchall()
    rows.sort(key=lambda row: (str(row["claim_id"]) != claims["corrected"] or row["seq"] != 4))
    return [read(owner, view, _as_sent(row), str(row["id"])).outcome for row in rows]


def _tables(owner, view: View) -> tuple[list, list]:
    author = owner.execute(f"""select author_x_user_id, hits, misses, voids, corrected
        from stats_v{view.version}_author order by 1""").fetchall()
    daily = owner.execute(f"select * from stats_v{view.version}_daily order by day").fetchall()
    return author, daily


def test_version_2_from_nothing_equals_version_1_and_a_replay_changes_nothing(owner):
    claims = _history(owner)
    owner.execute("set local role stats_rw")  # version 1 with the reader's own grants
    outcomes = _feed(owner, V1, claims)
    assert outcomes.count("rejected") == 1 and outcomes.count("duplicate") == 3  # the gap, filled before seq 4
    built = _tables(owner, V1)
    assert built[0] == [("a1", 0, 1, 1, 1)], "hit corrected to miss, one void; b2's verdict unreadable"
    days = {row[0].day: row[1:] for row in built[1]}
    assert days[1] == (2, 0, 0, 0, 0, 0, 0, 0, 0)
    assert days[3] == (0, 2, 0, 0, 1, 0, 0, 1, 0)  # judged twice (one unreadable is not counted), settled, refunded
    assert days[4] == (0, 0, 1, 0, 0, 0, 0, 0, 0) and days[9] == (0, 0, 0, 1, 0, 0, 0, 0, 0)

    assert set(_feed(owner, V1, claims)) == {"duplicate", "rejected"}  # a replay to one broker
    assert _tables(owner, V1) == built

    owner.execute("reset role")
    for table in ("author", "daily"):
        owner.execute(f"create table stats_v2_{table} (like stats_v1_{table} including all)")
    assert rebuild.tables_ready(owner, V2) is None
    rebuilt = rebuild.from_postgres(owner, V2)
    assert rebuilt["applied"] == 11 and rebuilt["rejected"] == 1
    assert _tables(owner, V2) == built  # SC-1208: row for row
    assert rebuild.from_postgres(owner, V2)["duplicate"] == 11  # a rerun resumes and changes nothing
    assert _tables(owner, V2) == built
    assert owner.execute("""select count(*) from processed_events where reader = 'statistics:v2'""").fetchone()[0] \
        == 12, "its own ledger, never version 1's (FR-1207)"


def test_a_version_without_its_tables_is_refused(owner):
    assert "does not exist" in (rebuild.tables_ready(owner, View(9)) or "")
