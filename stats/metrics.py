"""The statistics reader's metrics: the reader series every Node reader keeps (src/observability/metrics.ts), under the
same names so the dashboard's panels include it, and business gauges read from the view (spec 012 plan)."""

from __future__ import annotations

import logging
import os
from typing import TYPE_CHECKING

import psycopg
from prometheus_client import Counter, Gauge, Histogram, start_http_server
from psycopg import sql

if TYPE_CHECKING:
    from stats.projection import View

log = logging.getLogger("vaticeno.stats")

SECONDS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10]
MESSAGES = Counter("vaticeno_messages_processed", "Messages a reader or consumer handled, by outcome",
                   ["consumer", "outcome"])
DURATION = Histogram("vaticeno_message_processing_seconds", "Time to handle one message", ["consumer"],
                     buckets=SECONDS)
AGE = Histogram("vaticeno_event_age_seconds", "Seconds from an event being observed to a reader handling it",
                ["consumer"], buckets=[0.1, 0.5, 1, 5, 15, 60, 300, 900, 3600])
REJECTED = Counter("vaticeno_events_rejected", "Events a reader could not read, gap rows included", ["reader"])
VERDICTS = Gauge("vaticeno_stats_verdicts", "Verdicts in the statistics view, by outcome", ["view", "outcome"])
AUTHORS = Gauge("vaticeno_stats_authors", "Authors with at least one verdict in the statistics view", ["view"])


def serve() -> None:
    """On a listener of its own; METRICS_PORT unset → none, as the status page and the settlement worker."""
    if not os.environ.get("METRICS_PORT"):
        return
    try:  # a port already taken costs the metrics, never the reader
        start_http_server(int(os.environ["METRICS_PORT"]), addr=os.environ.get("LISTEN_HOST") or "127.0.0.1")
    except OSError:
        log.exception("stats.metrics_listen_failed port=%s", os.environ["METRICS_PORT"])


def refresh(conn: psycopg.Connection, view: View) -> None:
    """The business gauges, from the view's own table: a rebuilt version reports what it holds."""
    hits, misses, voids, authors = conn.execute(sql.SQL(
        "select coalesce(sum(hits), 0), coalesce(sum(misses), 0), coalesce(sum(voids), 0), count(*) from {}"
    ).format(view.author)).fetchone()
    name = view.reader
    for outcome, count in (("hit", hits), ("miss", misses), ("void", voids)):
        VERDICTS.labels(name, outcome).set(count)
    AUTHORS.labels(name).set(authors)


def clear() -> None:
    """This reader exports no counts: another holds partition 0 (stats/consumer.py)."""
    VERDICTS.clear()
    AUTHORS.clear()
