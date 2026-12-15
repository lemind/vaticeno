"""The Python tests' database: one throwaway database per run, next to DATABASE_URL, migrated by the Node migrator
and dropped at the end, as the Node tests do (src/db/scratch.ts). No test touches the developer's database (spec 012,
owner 2026-12-14). Its URL replaces DATABASE_URL for the run, so forked workers and helpers reach it too.
"""

from __future__ import annotations

import os
import shutil
import subprocess
from collections.abc import Iterator
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit

import psycopg
import pytest

ROOT = Path(__file__).resolve().parent
PREFIX = "vaticeno_pytest_"


def _admin_url() -> str | None:
    if os.environ.get("DATABASE_URL"):
        return os.environ["DATABASE_URL"]
    env = ROOT / ".env"
    if env.exists():
        for line in env.read_text().splitlines():
            if line.startswith("DATABASE_URL="):
                return line.split("=", 1)[1].strip()
    return None


def _unavailable(reason: str) -> None:
    if os.environ.get("REQUIRE_CHAIN_TESTS"):
        pytest.fail(reason)
    pytest.skip(reason)


@pytest.fixture(scope="session")
def scratch_db() -> Iterator[str]:
    """The run's database URL; a test that needs it skips when no Postgres is running (fails in CI)."""
    admin_url = _admin_url()
    if not admin_url:
        _unavailable("no DATABASE_URL")
    node = shutil.which("node")
    if not node:
        _unavailable("node is needed to migrate the test database")
    try:
        admin = psycopg.connect(admin_url, autocommit=True, connect_timeout=3)
    except psycopg.Error:
        _unavailable("the local database is not running")
    name = f"{PREFIX}{os.getpid()}"
    admin.execute(f'drop database if exists "{name}" with (force)')
    admin.execute(f'create database "{name}"')
    url = urlunsplit(urlsplit(admin_url)._replace(path=f"/{name}"))
    try:
        migrated = subprocess.run([node, "--import", "tsx", "src/cli/db-migrate.ts"], cwd=ROOT, capture_output=True,
                                  text=True, env={**os.environ, "DATABASE_URL": url}, timeout=120)
        assert migrated.returncode == 0, f"migrating the test database failed:\n{migrated.stdout}{migrated.stderr}"
        previous = os.environ.get("DATABASE_URL")
        os.environ["DATABASE_URL"] = url
        os.environ.setdefault("EVENT_BROKERS", "kafka,rabbitmq")  # as in the cluster; settle/events.py
        yield url
        if previous is None:
            del os.environ["DATABASE_URL"]
        else:
            os.environ["DATABASE_URL"] = previous
    finally:
        admin.execute(f'drop database if exists "{name}" with (force)')
        admin.close()

