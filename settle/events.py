"""Chain events (spec 012 FR-1203, data-model "Chain observation"): what each known stake's state says happened,
written once into `events` with a pending row for each broker the deployment runs. Reads are pinned to one
finalized block per pass, so an event is never written from a state a reorganisation could take back. The worker
still decides nothing: it records.

Each pass reads at most `EVENTS_STAKES_PER_PASS` unfinished stakes from `stake_watch`, never-read first, then the
longest unread, so the list may grow without bound and no stake starves. A stake in an end state is never read again.
"""

from __future__ import annotations

import logging
import os
from dataclasses import dataclass
from datetime import UTC, datetime

import psycopg
from psycopg.types.json import Jsonb

from settle.chain import Observation, Stake, claim_hash

STAKES_PER_PASS = int(os.environ.get("EVENTS_STAKES_PER_PASS", "200"))
CLAIMS_PER_PASS = 200
END_STATES = {"Paid", "Voided", "Refunded", "Expired"}
# A stake list is final once the finalized block is past the deadline; the hour is margin for clock and finality.
LISTED_MARGIN_SECONDS = 3600
BROKERS = ("kafka", "rabbitmq")
SCHEMA_VERSION = 1  # the envelope version this writer stamps (src/events/envelope.ts SCHEMA_VERSION)
# HACK(rpc): SPECULATIVE: what a node without the pinned block's state answers (geth, nitro, reth, erigon), from their
# sources, never seen from our RPCs; it only names the log line. See research.md R13. REVISIT: when one is seen.
STATE_UNAVAILABLE = ("missing trie node", "historical state", "state is not available", "header not found",
                     "state not available", "pruned")

log = logging.getLogger("vaticeno.settle.events")


def delivering_brokers() -> tuple[str, ...]:
    """The brokers this deployment runs (EVENT_BROKERS); unset on the droplet, so its events leave no pending rows."""
    named = {name.strip() for name in os.environ.get("EVENT_BROKERS", "").split(",") if name.strip()}
    if unknown := named - set(BROKERS):
        raise ValueError(f"EVENT_BROKERS names no broker: {sorted(unknown)}")
    return tuple(broker for broker in BROKERS if broker in named)


@dataclass(frozen=True)
class Derived:
    type: str
    occurred_at: int | None  # unix seconds; None when the chain keeps no time for it
    derived: bool  # inferred from a later state, not seen itself


def derive(stake: Stake) -> list[Derived]:
    """The data-model derivation table: the events a state implies, oldest first, the observed one last."""
    settled = stake.settled_at or None
    if stake.state == "Matched":
        chain = [("stake.matched", None)]
    elif stake.state == "Settled":
        chain = [("stake.matched", None), ("stake.settled", settled)]
    elif stake.state == "Paid":
        chain = [("stake.matched", None), ("stake.settled", settled), ("stake.paid", None)]
    elif stake.state == "Voided":
        chain = [("stake.matched", None), ("stake.settled", settled), ("stake.voided", None)]
    elif stake.state == "Refunded" and stake.outcome == "void":
        # An on-chain VOID refunds in the settling call itself.
        chain = [("stake.matched", None), ("stake.settled", settled), ("stake.refunded", settled)]
    elif stake.state == "Refunded":
        chain = [("stake.matched", None), ("stake.refunded", None)]
    elif stake.state == "Expired":
        chain = [("stake.expired", None)]
    else:  # Open: an offer nobody has taken yet is not an event
        chain = []
    return [Derived(t, at, i < len(chain) - 1) for i, (t, at) in enumerate(chain)]


def observe_stakes(conn: psycopg.Connection, escrow, limit: int = STAKES_PER_PASS) -> int:
    """One pass of the step; returns how many events it wrote. A node without the finalized state, or any read
    error, ends the step for this pass with one log line: events wait, they are never written from a newer block."""
    contract = escrow.ledger_address
    claims = _rows(conn, """
        select o.claim_id::text, c.slug, extract(epoch from c.deadline_at)::bigint as deadline
        from settlement_outbox o join claims c on c.id = o.claim_id
        where o.network = %s and o.claim_hash is not null and o.stakes_listed_at is null
        order by c.deadline_at limit %s
    """, (escrow.network, CLAIMS_PER_PASS))
    watch = _rows(conn, """
        select stake_id, claim_id::text from stake_watch
        where network = %s and contract = %s and done_at is null
        order by last_read_at nulls first, stake_id limit %s
    """, (escrow.network, contract, limit))
    hashes = {claim_hash(row["slug"]): row for row in claims}
    try:
        seen = escrow.observe([int(row["stake_id"]) for row in watch], list(hashes))
    except Exception as error:  # noqa: BLE001 — any read failure only delays events; the next pass reads again
        text = str(error).lower()
        kind = "events.state_unavailable" if any(s in text for s in STATE_UNAVAILABLE) else "events.read_failed"
        log.warning("%s network=%s error=%s", kind, escrow.network, error)
        return 0
    if seen.stopped:  # what was read still counts; the rest is read first next pass
        log.warning("events.read_partial network=%s claims=%s stakes=%s error=%s", escrow.network,
                    len(seen.listed), len(seen.stakes), seen.stopped)

    for hash_, ids in seen.listed.items():
        row = hashes[hash_]
        for stake_id in ids:
            _execute(conn, """insert into stake_watch (network, contract, stake_id, claim_id) values (%s, %s, %s, %s)
                on conflict do nothing""", (escrow.network, contract, stake_id, row["claim_id"]))
        if seen.block_time > row["deadline"] + LISTED_MARGIN_SECONDS:
            _execute(conn, """update settlement_outbox set stakes_listed_at = now()
                where claim_id = %s and network = %s and stakes_listed_at is null""",
                     (row["claim_id"], escrow.network))

    written = 0
    for row in watch:
        stake = seen.stakes.get(int(row["stake_id"]))
        if stake is None:  # not read this pass: its last_read_at stays oldest, so it is read first next pass
            continue
        try:
            written += _record(conn, escrow, row["claim_id"], stake, seen)
        except (psycopg.errors.LockNotAvailable, psycopg.errors.QueryCanceled) as error:
            # The bounded lock gave up (constitution VII 2.13.0): the claim was busy; this stake is read again.
            log.warning("events.claim_busy network=%s stake=%s error=%s", escrow.network, stake.id, error)
    return written


def _record(conn: psycopg.Connection, escrow, claim_id: str, stake: Stake, seen: Observation) -> int:
    """The missing events of one stake, under the claim's row lock, in one bounded transaction with no chain call."""
    contract = escrow.ledger_address
    key = (escrow.network, contract, stake.id)
    events = derive(stake)
    have = {r["type"] for r in _rows(conn, """select type from events
        where origin = 'chain' and network = %s and contract = %s and stake_id = %s""", key)}
    missing = [e for e in events if e.type not in have]
    done = stake.state in END_STATES
    with conn.transaction():
        if missing:
            conn.execute("set local lock_timeout = '2s'")
            conn.execute("set local statement_timeout = '5s'")
            conn.execute("select 1 from claims where id = %s for update", (claim_id,))
            # Checked again under the lock: a second worker may have written them meanwhile.
            have = {r[0] for r in conn.execute("""select type from events
                where origin = 'chain' and network = %s and contract = %s and stake_id = %s""", key).fetchall()}
            missing = [e for e in events if e.type not in have]
        brokers = delivering_brokers()
        for event in missing:
            seq = conn.execute("update claims set event_seq = event_seq + 1 where id = %s returning event_seq",
                               (claim_id,)).fetchone()[0]
            facts = {"network": escrow.network, "contract": contract, "stakeId": str(stake.id), "state": stake.state,
                     "observedBlock": seen.block_number, "derived": event.derived}
            if stake.outcome != "none":
                facts["outcome"] = stake.outcome
            if stake.settled_at:
                facts["settledAt"] = _iso(stake.settled_at)
            event_id, pos = conn.execute("""
                insert into events (claim_id, seq, type, schema_version, origin, facts, occurred_at, network, contract,
                  stake_id, observed_block_number, observed_block_hash)
                values (%s, %s, %s, %s, 'chain', %s, %s, %s, %s, %s, %s, %s) returning id, pos
            """, (claim_id, seq, event.type, SCHEMA_VERSION, Jsonb(facts),
                  datetime.fromtimestamp(event.occurred_at, UTC) if event.occurred_at else None,
                  escrow.network, contract, stake.id, seen.block_number, seen.block_hash)).fetchone()
            for broker in brokers:
                conn.execute("insert into event_pending (event_id, broker, pos) values (%s, %s, %s)",
                             (event_id, broker, pos))
            log.info("events.recorded network=%s stake=%s type=%s seq=%s block=%s", escrow.network, stake.id,
                     event.type, seq, seen.block_number)
        conn.execute("""update stake_watch set last_read_at = now(), done_at = case when %s then now() end
            where network = %s and contract = %s and stake_id = %s""", (done, *key))
    return len(missing)


def _iso(unix: int) -> str:
    return datetime.fromtimestamp(unix, UTC).isoformat().replace("+00:00", "Z")


def _rows(conn: psycopg.Connection, sql: str, params: tuple = ()) -> list[dict]:
    cur = conn.execute(sql, params)
    names = [c.name for c in cur.description]
    return [dict(zip(names, r, strict=True)) for r in cur.fetchall()]


def _execute(conn: psycopg.Connection, sql: str, params: tuple) -> None:
    conn.execute(sql, params)
