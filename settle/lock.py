"""One sending worker per market, whatever runs (spec 012 research R9).

One session holds an advisory lock on the network for the worker's life, and every pass runs on it; lost, the
worker exits for its supervisor to restart. Session pooler only (research R9).
"""

from __future__ import annotations

import logging
import time

import psycopg

log = logging.getLogger("settle.lock")

WAIT_SECONDS = 30
CONNECT_TIMEOUT_SECONDS = 10
# A dead peer is noticed in about a minute rather than the OS's two hours; the numbers are not measured (UNRECONCILED).
KEEPALIVE = {"keepalives": 1, "keepalives_idle": 30, "keepalives_interval": 10, "keepalives_count": 3,
             "tcp_user_timeout": 60_000}


def lock_name(network: str) -> str:
    """The network, as the outbox rows are split: a second contract on the same network is the same lock."""
    return f"settle:{network}"


def try_lock(url: str, network: str) -> psycopg.Connection | None:
    """The connection holding the lock, or None when another worker holds it."""
    conn = psycopg.connect(url, autocommit=True, connect_timeout=CONNECT_TIMEOUT_SECONDS, **KEEPALIVE)
    row = conn.execute("select pg_try_advisory_lock(hashtext(%s))", (lock_name(network),)).fetchone()
    if row and row[0]:
        return conn
    conn.close()
    return None


def hold_lock(url: str, network: str) -> psycopg.Connection:
    """Waits until this worker holds the network's lock; the connection must stay open for the worker's life."""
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
        time.sleep(WAIT_SECONDS)


def ensure_held(conn: psycopg.Connection, network: str) -> None:
    """Exits non-zero when the lock's connection is gone: another worker may already hold the lock."""
    try:
        conn.execute("select 1")
    except psycopg.Error:
        log.exception("settle.lock_lost network=%s", network)
        raise SystemExit(1) from None
