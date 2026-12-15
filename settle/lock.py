"""One sending worker per market, whatever runs (spec 012 research R9).

One session holds an advisory lock on the network for the worker's life, and every pass runs on it; lost, the
worker exits for its supervisor to restart. Session pooler only: the lock cannot tell it is behind a transaction
pooler, so the deploy declares which in `DATABASE_POOLER` (research R9, ADR 016).
"""

from __future__ import annotations

import logging
import os
import time

import psycopg

from settle.alerts import Alerts

log = logging.getLogger("settle.lock")

WAIT_SECONDS = 30
# Waiting this long, the holder may be a dead session the server has not noticed yet (up to its TCP keepalive).
STUCK_WAITS = 20
CONNECT_TIMEOUT_SECONDS = 10
# A dead peer is noticed in about a minute rather than the OS's two hours; the numbers are not measured (UNRECONCILED).
KEEPALIVE = {"keepalives": 1, "keepalives_idle": 30, "keepalives_interval": 10, "keepalives_count": 3,
             "tcp_user_timeout": 60_000}


def lock_name(network: str) -> str:
    """The network, as the outbox rows are split: a second contract on the same network is the same lock."""
    return f"settle:{network}"


def assert_session_pooler(env: dict[str, str] | None = None) -> None:
    """Refuses to start behind a transaction pooler, as `src/jobs/lock.ts` does: there the lock holds nothing."""
    pooler = (env if env is not None else os.environ).get("DATABASE_POOLER") or "session"
    if pooler != "session":
        raise SystemExit(f"session advisory lock refused: DATABASE_POOLER={pooler} (the settle worker needs session)")


def try_lock(url: str, network: str) -> psycopg.Connection | None:
    """The connection holding the lock, or None when another worker holds it."""
    conn = psycopg.connect(url, autocommit=True, connect_timeout=CONNECT_TIMEOUT_SECONDS, **KEEPALIVE)
    row = conn.execute("select pg_try_advisory_lock(hashtext(%s))", (lock_name(network),)).fetchone()
    if row and row[0]:
        return conn
    conn.close()
    return None


def hold_lock(url: str, network: str, alerts: Alerts | None = None) -> psycopg.Connection:
    """Waits until this worker holds the network's lock; the connection must stay open for the worker's life. Ten
    minutes of waiting alerts once: nothing on this network is sent meanwhile."""
    assert_session_pooler()
    waits = 0
    while True:
        try:
            conn = try_lock(url, network)
        except psycopg.Error:
            log.exception("settle.lock_unreachable network=%s", network)
            conn = None
        if conn:
            log.info("settle.lock_held network=%s", network)
            return conn
        log.info("settle.lock_waiting network=%s: another worker sends for this network", network)
        waits += 1
        if waits == STUCK_WAITS and alerts:
            alerts.raise_once("lock_stuck", network, f"no lock after {STUCK_WAITS * WAIT_SECONDS} s: nothing is sent")
        time.sleep(WAIT_SECONDS)


def ensure_held(conn: psycopg.Connection, network: str) -> None:
    """Exits non-zero unless this session still holds the network's lock: another worker may hold it now.

    A backstop for a session that moved or dropped, not a pooler test: a pooler that kept the server session would
    still show the lock here (ADR 016)."""
    try:
        row = conn.execute(
            "select exists (select 1 from pg_locks where locktype = 'advisory' and granted"
            " and pid = pg_backend_pid() and objsubid = 1"
            " and ((classid::bigint << 32) | objid::bigint) = hashtext(%s)::bigint)",
            (lock_name(network),),
        ).fetchone()
    except psycopg.Error:
        log.exception("settle.lock_lost network=%s", network)
        raise SystemExit(1) from None
    if not (row and row[0]):
        log.error("settle.lock_lost network=%s: the session no longer holds it", network)
        raise SystemExit(1)
