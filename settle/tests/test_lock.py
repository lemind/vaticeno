"""One sending worker per market (spec 012 T1231, research R9)."""

import psycopg
import pytest

from settle.lock import ensure_held, try_lock
from settle.tests.test_worker import _database_url, _require

MARKET = ("84532", "0x00000000000000000000000000000000000000aB")


@pytest.fixture
def url() -> str:
    found = _database_url()
    if not found:
        _require("no DATABASE_URL")
    try:
        psycopg.connect(found, connect_timeout=3).close()
    except psycopg.Error:
        _require("the local database is not running")
    return found


def test_two_workers_on_one_market_only_one_holds_the_lock(url):
    first = try_lock(url, *MARKET)
    assert first is not None
    try:
        assert try_lock(url, *MARKET) is None, "the second worker waits and never sends"
        other = try_lock(url, MARKET[0], "0x00000000000000000000000000000000000000cD")
        assert other is not None, "another contract is another market"
        other.close()
    finally:
        first.close()
    second = try_lock(url, *MARKET)
    assert second is not None, "the lock passes on once its holder is gone"
    second.close()


def test_a_dropped_lock_connection_exits_non_zero(url):
    held = try_lock(url, *MARKET)
    assert held is not None
    pid = held.info.backend_pid
    with psycopg.connect(url, autocommit=True) as admin:
        admin.execute("select pg_terminate_backend(%s)", (pid,))
    with pytest.raises(SystemExit) as stopped:
        ensure_held(held, MARKET[0])
    assert stopped.value.code == 1
    held.close()
