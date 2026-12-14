"""One sending worker per network (spec 012 T1231, research R9)."""

import psycopg
import pytest

from settle.lock import ensure_held, try_lock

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
