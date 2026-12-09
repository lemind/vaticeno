"""One sending worker per market, whatever runs (spec 012 research R9).

A dedicated session connection takes a Postgres advisory lock for the network and contract and keeps it for the
worker's life. Without the lock a worker waits and never sends; with the lock's connection gone it exits non-zero,
and its supervisor (systemd, Kubernetes) starts it again. Through the session pooler only: a transaction pooler
would hand the locked server connection to other clients.
"""

from __future__ import annotations

import logging
import time

import psycopg

log = logging.getLogger("settle.lock")

WAIT_SECONDS = 30
CONNECT_TIMEOUT_SECONDS = 10


def lock_name(network: str, contract: str) -> str:
    return f"settle:{network}:{contract.lower()}"


def try_lock(url: str, network: str, contract: str) -> psycopg.Connection | None:
    """The connection holding the lock, or None when another worker holds it."""
    conn = psycopg.connect(url, autocommit=True, connect_timeout=CONNECT_TIMEOUT_SECONDS)
    row = conn.execute("select pg_try_advisory_lock(hashtext(%s))", (lock_name(network, contract),)).fetchone()
    if row and row[0]:
        return conn
    conn.close()
    return None


def hold_lock(url: str, network: str, contract: str) -> psycopg.Connection:
    """Waits until this worker holds the market's lock; the connection must stay open for the worker's life."""
    while True:
        try:
            conn = try_lock(url, network, contract)
        except psycopg.Error:
            log.exception("settle.lock_unreachable network=%s", network)
            conn = None
        if conn:
            log.info("settle.lock_held network=%s contract=%s", network, contract)
            return conn
        log.info("settle.lock_waiting network=%s: another worker sends for this market", network)
        time.sleep(WAIT_SECONDS)


def ensure_held(conn: psycopg.Connection, network: str) -> None:
    """Exits non-zero when the lock's connection is gone: another worker may already hold the lock."""
    try:
        conn.execute("select 1")
    except psycopg.Error:
        log.exception("settle.lock_lost network=%s", network)
        raise SystemExit(1) from None
