"""Chain events (spec 012 T1210): each stake state once, read at the finalized block, in bounded fair batches.
On anvil started by the tests themselves, as test_worker.py does; anvil finalizes 64 blocks behind the head."""

from __future__ import annotations

import threading
import time

import psycopg
import pytest

from settle import events as events_step
from settle.chain import Observation, Stake, claim_hash, read_each
from settle.events import derive, observe_stakes
from settle.tests.test_worker import (
    DAY,
    MAKER,
    TAKER,
    USDC,
    _chain_now,
    _database_url,
    _final_verdict,
    _locked_claim,
    _now,
    _row,
    _send,
    _stake_state,
    _warp_to,
)
from settle.worker import run_once


def _finalize(w3) -> None:
    """Mine past anvil's finality depth, so what just happened is in the finalized block."""
    w3.provider.make_request("anvil_mine", [65])


def _events(owner, claim_id: str) -> list[tuple]:
    return owner.execute("""select seq, type, stake_id::int, (facts->>'derived')::bool, occurred_at is not null
        from events where claim_id = %s order by seq""", (claim_id,)).fetchall()


def _seq(owner, claim_id: str) -> int:
    return owner.execute("select event_seq from claims where id = %s", (claim_id,)).fetchone()[0]


def _open(fx, db, claim) -> int:
    w3, escrow = fx["w3"], fx["escrow"]
    row = _row(db["owner"], claim)
    _send(w3, MAKER, escrow.functions.open(
        claim_hash(claim["slug"]), claim["deadline"], int(row["authorized_until"].timestamp()),
        bytes.fromhex(row["open_authorization"][2:]), True, 5 * USDC))
    return escrow.functions.stakesOf(claim_hash(claim["slug"])).call()[-1]


def _void_verdict(owner, claim: dict) -> None:
    """A person's final VOID (a final VOID needs one, 0031): nothing establishes it, so no evidence row."""
    owner.execute("update claims set status = 'resolving' where id = %s", (claim["id"],))
    owner.execute("""insert into resolutions (claim_id, outcome, decided_by, review_status, decided_at, void_reason)
        values (%s, 'void', 'human', 'final', now(), 'unresolvable')""", (claim["id"],))
    owner.execute("update settlement_outbox set outcome = 'void', state = 'pending' where claim_id = %s",
                  (claim["id"],))


def _observe(fx, db) -> int:
    _finalize(fx["w3"])
    return observe_stakes(db["worker"], fx["client"])


def test_settle_then_pay_one_event_per_state_at_the_finalized_block_and_a_rerun_writes_nothing(chain_v2, db):
    fx, owner = chain_v2, db["owner"]
    w3, escrow = fx["w3"], fx["escrow"]
    claim = _locked_claim(owner, _chain_now(w3) + 3 * DAY)
    run_once(db["worker"], fx["client"], _now(w3))
    stake = _open(fx, db, claim)
    _send(w3, TAKER, escrow.functions.accept(stake))

    # Matched, but not yet final: nothing is written from an unfinalized block.
    _observe(fx, db)  # lists the claim's stakes
    w3.provider.make_request("evm_mine", [])
    assert observe_stakes(db["worker"], fx["client"]) == 1
    assert [e[1] for e in _events(owner, claim["id"])] == ["stake.matched"]

    _warp_to(w3, claim["deadline"] + 3600)
    _final_verdict(owner, claim, "hit")
    run_once(db["worker"], fx["client"], _now(w3))  # settles
    assert _stake_state(escrow, stake) == 3
    assert _observe(fx, db) == 1
    settled_at = escrow.functions.stakes(stake).call()[6]
    _warp_to(w3, settled_at + 72 * 3600)
    run_once(db["worker"], fx["client"], _now(w3))  # pays out
    assert _stake_state(escrow, stake) == 4
    assert _observe(fx, db) == 1
    assert _events(owner, claim["id"]) == [
        (1, "stake.matched", stake, False, False),
        (2, "stake.settled", stake, False, True),
        (3, "stake.paid", stake, False, False),
    ]
    block = owner.execute("select max(observed_block_number) from events").fetchone()[0]
    assert block <= w3.eth.get_block("finalized")["number"]
    assert owner.execute("select count(*) from event_pending").fetchone()[0] == 6

    # Paid is an end state: never read again, and a second pass changes neither the events nor the sequence.
    assert _observe(fx, db) == 0
    assert (len(_events(owner, claim["id"])), _seq(owner, claim["id"])) == (3, 3)
    assert owner.execute("select done_at is not null from stake_watch").fetchone()[0]


def test_a_void_verdict_a_refund_and_an_expired_offer_first_seen_late_are_derived(chain_v2, db):
    fx, owner = chain_v2, db["owner"]
    w3, escrow = fx["w3"], fx["escrow"]
    voided = _locked_claim(owner, _chain_now(w3) + 3 * DAY)
    untouched = _locked_claim(owner, _chain_now(w3) + 3 * DAY)
    run_once(db["worker"], fx["client"], _now(w3))
    a = _open(fx, db, voided)
    _send(w3, TAKER, escrow.functions.accept(a))
    b = _open(fx, db, untouched)
    _send(w3, TAKER, escrow.functions.accept(b))
    c = _open(fx, db, untouched)  # never taken

    _warp_to(w3, voided["deadline"] + 3600)
    _void_verdict(owner, voided)
    run_once(db["worker"], fx["client"], _now(w3))  # VOID on chain refunds at once; the offer expires
    _warp_to(w3, untouched["deadline"] + 14 * DAY)
    run_once(db["worker"], fx["client"], _now(w3))  # no verdict ever: the timeout refund
    assert [_stake_state(escrow, i) for i in (a, b, c)] == [6, 6, 7]

    _observe(fx, db)  # the first pass only lists the stakes
    _observe(fx, db)
    assert _events(owner, voided["id"]) == [
        (1, "stake.matched", a, True, False),
        (2, "stake.settled", a, True, True),
        (3, "stake.refunded", a, False, True),
    ]
    got = {(e[1], e[2], e[3]) for e in _events(owner, untouched["id"])}
    assert got == {("stake.matched", b, True), ("stake.refunded", b, False), ("stake.expired", c, False)}
    # Both lists were read past their deadlines: final, never read again.
    assert owner.execute("select count(*) from settlement_outbox where stakes_listed_at is null").fetchone()[0] == 0


def test_a_payout_anyone_sends_long_after_the_hold_is_still_recorded(chain_v2, db):
    fx, owner = chain_v2, db["owner"]
    w3, escrow = fx["w3"], fx["escrow"]
    claim = _locked_claim(owner, _chain_now(w3) + 3 * DAY)
    run_once(db["worker"], fx["client"], _now(w3))
    stake = _open(fx, db, claim)
    _send(w3, TAKER, escrow.functions.accept(stake))
    _warp_to(w3, claim["deadline"] + 3600)
    _final_verdict(owner, claim, "hit")
    run_once(db["worker"], fx["client"], _now(w3))
    _observe(fx, db)
    _observe(fx, db)
    _warp_to(w3, claim["deadline"] + 200 * DAY)
    _send(w3, TAKER, escrow.functions.payout(stake))  # a stranger, months later
    _observe(fx, db)
    assert [e[1] for e in _events(owner, claim["id"])] == ["stake.matched", "stake.settled", "stake.paid"]


def test_an_observation_as_settle_rw_raises_the_claims_row_version(chain_v2, db):
    fx, owner = chain_v2, db["owner"]
    w3, escrow = fx["w3"], fx["escrow"]
    claim = _locked_claim(owner, _chain_now(w3) + 3 * DAY)
    run_once(db["worker"], fx["client"], _now(w3))
    _send(w3, TAKER, escrow.functions.accept(_open(fx, db, claim)))
    _observe(fx, db)
    before = owner.execute("select row_version from claims where id = %s", (claim["id"],)).fetchone()[0]
    assert _observe(fx, db) == 1  # written as settle_rw, which has no grant on row_version
    after = owner.execute("select row_version from claims where id = %s", (claim["id"],)).fetchone()[0]
    assert after == before + 1


def test_a_database_error_in_the_step_never_stops_finish_stakes(chain_v2, db, monkeypatch):
    fx, owner = chain_v2, db["owner"]
    w3, escrow = fx["w3"], fx["escrow"]
    claim = _locked_claim(owner, _chain_now(w3) + 3 * DAY)
    run_once(db["worker"], fx["client"], _now(w3))
    stake = _open(fx, db, claim)  # never taken: expires after the deadline

    def broken(*_args, **_kwargs):
        raise psycopg.errors.UndefinedTable("events is gone")
    monkeypatch.setattr("settle.worker.observe_stakes", broken)
    _warp_to(w3, claim["deadline"] + 3600)
    assert run_once(db["worker"], fx["client"], _now(w3)).finished == 1
    assert _stake_state(escrow, stake) == 7


# ---- the derivation table, every row ----


def _s(state: str, outcome: str = "none", settled_at: int = 0) -> Stake:
    return Stake(id=1, claim_hash=b"\0" * 32, deadline=0, state=state, settled_at=settled_at, outcome=outcome)


@pytest.mark.parametrize(("stake", "expected"), [
    (_s("Open"), []),
    (_s("Matched"), [("stake.matched", None, False)]),
    (_s("Settled", "hit", 50), [("stake.matched", None, True), ("stake.settled", 50, False)]),
    (_s("Paid", "hit", 50), [("stake.matched", None, True), ("stake.settled", 50, True), ("stake.paid", None, False)]),
    (_s("Voided", "miss", 50),
     [("stake.matched", None, True), ("stake.settled", 50, True), ("stake.voided", None, False)]),
    (_s("Refunded", "void", 50),
     [("stake.matched", None, True), ("stake.settled", 50, True), ("stake.refunded", 50, False)]),
    (_s("Refunded"), [("stake.matched", None, True), ("stake.refunded", None, False)]),
    (_s("Expired"), [("stake.expired", None, False)]),
])
def test_the_derivation_table(stake, expected):
    assert [(d.type, d.occurred_at, d.derived) for d in derive(stake)] == expected


# ---- bounded and fair, without a chain ----


class _AllMatched:
    """An escrow whose every stake is Matched at block 7: only the reading order is under test."""
    network = "84532"
    ledger_address = "0x" + "ab" * 20

    def __init__(self):
        self.reads: list[list[int]] = []

    def observe(self, stake_ids, hashes):
        self.reads.append(list(stake_ids))
        stakes = {i: Stake(id=i, claim_hash=b"\0" * 32, deadline=0, state="Matched") for i in stake_ids}
        return Observation(7, "0x" + "00" * 32, 0, stakes, {})


def test_a_thousand_stakes_in_batches_of_200_are_each_read_within_five_passes_oldest_first(db):
    owner = db["owner"]
    claim = _locked_claim(owner, 2_000_000_000)
    with owner.cursor().copy("copy stake_watch (network, contract, stake_id, claim_id) from stdin") as copy:
        for i in range(1, 1001):
            copy.write_row(("84532", _AllMatched.ledger_address, i, claim["id"]))
    escrow = _AllMatched()
    for _ in range(3):
        observe_stakes(db["worker"], escrow, limit=200)
    # A restart: a new escrow object and connection; the list and its read times are in Postgres.
    escrow = _AllMatched()
    worker = psycopg.connect(_database_url(), autocommit=True)
    worker.execute("set role settle_rw")
    for _ in range(2):
        observe_stakes(worker, escrow, limit=200)
    unread = owner.execute("select count(*) from stake_watch where last_read_at is null").fetchone()[0]
    assert unread == 0
    # Every stake was read once; the sixth pass starts again with the longest unread.
    observe_stakes(worker, escrow, limit=200)
    assert escrow.reads[-1] == list(range(1, 201))
    assert owner.execute("select count(*) from events").fetchone()[0] == 1000
    worker.close()


def test_with_no_broker_named_the_events_are_written_and_nothing_is_queued(db, monkeypatch):
    """The droplet runs no publisher: its history is kept, with no pending rows left to pile up."""
    monkeypatch.delenv("EVENT_BROKERS")
    owner = db["owner"]
    claim = _locked_claim(owner, 2_000_000_000)
    owner.execute("insert into stake_watch (network, contract, stake_id, claim_id) values (%s, %s, 1, %s)",
                  ("84532", _AllMatched.ledger_address, claim["id"]))
    assert observe_stakes(db["worker"], _AllMatched()) == 1
    assert owner.execute("select count(*) from event_pending").fetchone()[0] == 0
    monkeypatch.setenv("EVENT_BROKERS", "kafka,redis")
    with pytest.raises(ValueError, match="redis"):
        events_step.delivering_brokers()


def test_a_busy_claim_ends_only_that_stakes_write(db, monkeypatch):
    monkeypatch.setattr(events_step, "STAKES_PER_PASS", 10)
    owner = db["owner"]
    claim = _locked_claim(owner, 2_000_000_000)
    owner.execute("insert into stake_watch (network, contract, stake_id, claim_id) values (%s, %s, 1, %s)",
                  ("84532", _AllMatched.ledger_address, claim["id"]))
    holder = psycopg.connect(_database_url())
    holder.execute("select 1 from claims where id = %s for update", (claim["id"],))
    try:
        assert observe_stakes(db["worker"], _AllMatched()) == 0  # waited 2 s, gave up, nothing half-written
    finally:
        holder.rollback()
        holder.close()
    assert observe_stakes(db["worker"], _AllMatched()) == 1


def test_two_workers_recording_one_stake_at_once_write_one_set_and_the_other_nothing(chain_v2, db, scratch_db):
    """Both read "missing" while a third session holds the claim; the re-check under the lock stops the second."""
    fx, owner = chain_v2, db["owner"]
    w3, escrow = fx["w3"], fx["escrow"]
    claim = _locked_claim(owner, _chain_now(w3) + 3 * DAY)
    run_once(db["worker"], fx["client"], _now(w3))
    stake = _open(fx, db, claim)
    _send(w3, TAKER, escrow.functions.accept(stake))
    _observe(fx, db)  # lists the claim's stakes; the match is not final yet
    w3.provider.make_request("evm_mine", [])

    second = psycopg.connect(scratch_db, autocommit=True, connect_timeout=3)
    second.execute("set role settle_rw")
    # No key update: it blocks the step's `for update` and nothing else (a stake_watch row's key share passes).
    blocker = psycopg.connect(scratch_db, connect_timeout=3)
    blocker.execute("select 1 from claims where id = %s for no key update", (claim["id"],))
    results: dict[str, object] = {}

    def record(name: str, conn) -> None:
        try:
            results[name] = observe_stakes(conn, fx["client"])
        except Exception as error:  # kept for the assertion below to name
            results[name] = error

    threads = [threading.Thread(target=record, args=(name, conn)) for name, conn in
               (("first", db["worker"]), ("second", second))]
    try:
        for thread in threads:
            thread.start()
        deadline = time.monotonic() + 1.5  # inside the step's 2 s lock_timeout
        waiting = 0
        while waiting < 2 and time.monotonic() < deadline:
            waiting = owner.execute("""select count(*) from pg_stat_activity
                where wait_event_type = 'Lock' and query like 'select 1 from claims where id = %% for update'"""
                                    ).fetchone()[0]
            time.sleep(0.02)
        assert waiting == 2, "both workers read the stake as missing and wait on the claim"
    finally:
        blocker.rollback()
        blocker.close()
        for thread in threads:
            thread.join(timeout=30)
        second.close()
    assert all(isinstance(n, int) for n in results.values()), results
    assert sorted(results.values()) == [0, 1], results
    assert [e[1] for e in _events(owner, claim["id"])] == ["stake.matched"]
    assert _seq(owner, claim["id"]) == 1


def test_a_read_that_stops_partway_keeps_what_it_read():
    """A rate limit at the tenth call must not throw away the nine before it, or a pass never gets past it."""
    def stake_of(i):
        if i == 3:
            raise RuntimeError("429 Too Many Requests")
        return i

    listed, stakes, stopped = read_each([b"a", b"b"], [1, 2, 3, 4], lambda h: [1], stake_of)
    assert listed == {b"a": [1], b"b": [1]}
    assert stakes == {1: 1, 2: 2}
    assert stopped == "429 Too Many Requests"
    with pytest.raises(RuntimeError, match="missing trie node"):  # nothing read: the whole step waits, as before
        read_each([b"a"], [], lambda h: (_ for _ in ()).throw(RuntimeError("missing trie node")), stake_of)
