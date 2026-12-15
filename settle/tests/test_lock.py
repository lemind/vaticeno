"""One sending worker per network (spec 012 T1231, research R9)."""

import psycopg
import pytest

from settle.lock import assert_session_pooler, ensure_held, hold_lock, try_lock

NETWORK = "84532"


@pytest.fixture
def url(scratch_db) -> str:
    return scratch_db


def test_two_workers_on_one_network_only_one_holds_the_lock(url):
    first = try_lock(url, NETWORK)
    assert first is not None
    try:
        assert try_lock(url, NETWORK) is None, "the second worker waits and never sends"
        other = try_lock(url, "42161-usdt")
        assert other is not None, "another network is another lock"
        other.close()
    finally:
        first.close()
    second = try_lock(url, NETWORK)
    assert second is not None, "the lock passes on once its holder is gone"
    second.close()


def test_a_dropped_lock_connection_exits_non_zero(url):
    held = try_lock(url, NETWORK)
    assert held is not None
    pid = held.info.backend_pid
    with psycopg.connect(url, autocommit=True) as admin:
        admin.execute("select pg_terminate_backend(%s)", (pid,))
    with pytest.raises(SystemExit) as stopped:
        ensure_held(held, NETWORK)
    assert stopped.value.code == 1
    held.close()


def test_behind_a_transaction_pooler_the_worker_refuses_to_start(url, monkeypatch):
    monkeypatch.setenv("DATABASE_POOLER", "transaction")
    with pytest.raises(SystemExit, match="DATABASE_POOLER=transaction"):
        hold_lock(url, NETWORK)
    assert_session_pooler({})  # unset is the session default
    assert_session_pooler({"DATABASE_POOLER": "session"})


def test_a_live_connection_without_the_lock_exits_non_zero(url):
    with psycopg.connect(url, autocommit=True) as plain:
        with pytest.raises(SystemExit) as stopped:
            ensure_held(plain, NETWORK)
        assert stopped.value.code == 1


@pytest.mark.parametrize("network", [NETWORK, "8453", "42161-usdt", "728126428"])
def test_the_holder_passes_the_check_whatever_the_sign_of_the_lock_key(url, network):
    held = try_lock(url, network)
    assert held is not None
    try:
        ensure_held(held, network)
        with pytest.raises(SystemExit):
            ensure_held(held, "another-network")
    finally:
        held.close()


def test_a_long_wait_for_the_lock_alerts_once(url, monkeypatch):
    """A dead holder keeps the lock until the server notices; the waiting worker sends nothing, so it says so."""
    raised: list[str] = []

    class Recorder:
        def raise_once(self, name, network, detail):
            raised.append(name)

    sleeps = 0

    def sleep(_seconds):
        nonlocal sleeps
        sleeps += 1
        if sleeps == 5:
            raise TimeoutError("enough waiting")

    monkeypatch.setattr("settle.lock.time.sleep", sleep)
    monkeypatch.setattr("settle.lock.STUCK_WAITS", 2)
    held = try_lock(url, NETWORK)
    try:
        with pytest.raises(TimeoutError):
            hold_lock(url, NETWORK, Recorder())
    finally:
        held.close()
    assert raised == ["lock_stuck"]
