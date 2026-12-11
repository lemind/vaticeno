"""Spec 012 SC-1201, Python half (T1218a): stakes change on anvil while the settlement worker is killed at random
points. Each pass runs in a child process that SIGKILLs itself before a randomly chosen statement, so a pass dies
mid-transaction, between a chain call and its record, or not at all. Each stake event is still recorded once, in
per-claim order."""

from __future__ import annotations

import os
import random
import signal
import traceback

import psycopg
from web3 import Web3

from settle.chain import Escrow
from settle.tests.test_events import _finalize, _open, _void_verdict
from settle.tests.test_worker import (
    DAY,
    ORACLE,
    TAKER,
    _chain_now,
    _database_url,
    _final_verdict,
    _locked_claim,
    _now,
    _send,
    _stake_state,
    _warp_to,
)
from settle.worker import run_once

ROUNDS = 8  # killed passes after each chain change
MOST_STATEMENTS = 60  # a kill point is drawn from 1..this; a pass that runs fewer statements finishes


class _Dying:
    """The worker's connection, which kills its process just before its `at`-th statement or cursor."""

    def __init__(self, conn: psycopg.Connection, at: int):
        self._conn, self._left = conn, at

    def _step(self) -> None:
        self._left -= 1
        if self._left == 0:
            os.kill(os.getpid(), signal.SIGKILL)

    def execute(self, *args, **kwargs):
        self._step()
        return self._conn.execute(*args, **kwargs)

    def cursor(self, *args, **kwargs):
        self._step()
        return self._conn.cursor(*args, **kwargs)

    def __getattr__(self, name):
        return getattr(self._conn, name)


def _killed_pass(fx, at: int) -> bool:
    """One worker pass in its own process, with its own chain client and connection; True if it was killed."""
    pid = os.fork()
    if pid == 0:  # the child never returns: os._exit skips the parent's inherited connections
        code = 1
        try:
            w3 = Web3(Web3.HTTPProvider(fx["w3"].provider.endpoint_uri))
            client = Escrow(w3, fx["escrow"].address, w3.eth.chain_id, ORACLE, version=2)
            conn = psycopg.connect(_database_url(), autocommit=True)
            conn.execute("set role settle_rw")
            run_once(_Dying(conn, at), client, _now(w3))
            code = 0
        except BaseException:  # noqa: BLE001 — reported by the exit code
            traceback.print_exc()
        finally:
            os._exit(code)
    _, status = os.waitpid(pid, 0)
    if os.WIFSIGNALED(status):
        assert os.WTERMSIG(status) == signal.SIGKILL
        return True
    assert os.WEXITSTATUS(status) == 0, "a pass after a kill failed instead of carrying on"
    return False


def test_the_worker_killed_at_random_points_records_each_stake_event_once_in_claim_order(chain_v2, db):
    fx, owner = chain_v2, db["owner"]
    w3, escrow = fx["w3"], fx["escrow"]
    seed = int(os.environ.get("CRASH_SEED") or random.randrange(2**32))
    rng = random.Random(seed)
    deadline = _chain_now(w3) + 3 * DAY
    hit, miss, voided, undecided = claims = [_locked_claim(owner, deadline) for _ in range(4)]
    run_once(db["worker"], fx["client"], _now(w3))  # the authorizations the stakes open with
    taken: dict[str, list[int]] = {}
    offers: dict[str, int] = {}
    for claim in claims:
        taken[claim["id"]] = [_open(fx, db, claim) for _ in range(2)]
        for stake in taken[claim["id"]]:
            _send(w3, TAKER, escrow.functions.accept(stake))
        offers[claim["id"]] = _open(fx, db, claim)  # never taken: it expires

    kills = 0

    def killed_rounds() -> None:
        nonlocal kills
        for _ in range(ROUNDS):
            _finalize(w3)
            kills += _killed_pass(fx, rng.randint(1, MOST_STATEMENTS))

    killed_rounds()  # matched
    _warp_to(w3, deadline + 3600)
    _final_verdict(owner, hit, "hit")
    _final_verdict(owner, miss, "miss")
    _void_verdict(owner, voided)  # refunds in the settling call; `undecided` never gets a verdict
    killed_rounds()  # settled, voided refunds, offers expired
    _warp_to(w3, deadline + 4 * DAY)
    killed_rounds()  # past the 72-hour hold: paid
    _warp_to(w3, deadline + 15 * DAY)
    killed_rounds()  # past the timeout: the undecided claim's stakes refunded
    for _ in range(3):  # a worker that is left alone catches up
        _finalize(w3)
        run_once(db["worker"], fx["client"], _now(w3))
    note = f"CRASH_SEED={seed}, {kills} kills"
    assert kills >= ROUNDS // 2, note  # about half the passes die; a quiet pass runs too few statements

    ends = {hit["id"]: 4, miss["id"]: 4, voided["id"]: 6, undecided["id"]: 6}  # Paid, Refunded
    expected = {
        hit["id"]: ["stake.matched", "stake.settled", "stake.paid"],
        miss["id"]: ["stake.matched", "stake.settled", "stake.paid"],
        voided["id"]: ["stake.matched", "stake.settled", "stake.refunded"],
        undecided["id"]: ["stake.matched", "stake.refunded"],
    }
    for claim in claims:
        rows = owner.execute("select seq, stake_id::int, type from events where claim_id = %s order by seq",
                             (claim["id"],)).fetchall()
        seqs = [row[0] for row in rows]
        assert seqs == list(range(1, len(rows) + 1)), note
        assert owner.execute("select event_seq from claims where id = %s", (claim["id"],)).fetchone()[0] == len(rows)
        for stake in taken[claim["id"]]:
            assert _stake_state(escrow, stake) == ends[claim["id"]], note
            assert [row[2] for row in rows if row[1] == stake] == expected[claim["id"]], note
        assert _stake_state(escrow, offers[claim["id"]]) == 7, note  # Expired
        assert [row[2] for row in rows if row[1] == offers[claim["id"]]] == ["stake.expired"], note
    # Every event has its pending row for each broker, once: a killed pass left no event half-written.
    unpaired = owner.execute("""select count(*) from events e
        where (select count(*) from event_pending p where p.event_id = e.id) <> 2""").fetchone()[0]
    assert unpaired == 0, note
