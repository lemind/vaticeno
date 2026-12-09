"""Load over the public pages (003 FR-009). Local targets only — see load/guard.py.

Run it headless and ramp until p95 stops being flat:

    .venv/bin/locust -f load/locustfile.py --headless -H http://localhost:3000 \\
      -u 50 -r 10 -t 60s --only-summary

Start the server with `RATE_LIMIT_PER_MINUTE=1000000`: each user asks far faster than a reader, and the limit
(120 a minute per visitor, spec 012 FR-1213) would otherwise answer 429. Each user sends its own forwarded
address, which the server trusts from loopback, so the limit's count is still paid per visitor.

The three routes the public server serves are a claim page, an author page and health (001
`contracts/http.md`). `LOAD_SLUG` and `LOAD_AUTHOR` name the rows to request, comma-separated for many (each
request picks one); both default to a missing row, which still exercises routing and the database round trip.
"""

from __future__ import annotations

import itertools
import os
import random

from locust import HttpUser, between, events, task

from load.guard import check_target

SLUGS = os.environ.get("LOAD_SLUG", "none00").split(",")
AUTHORS = os.environ.get("LOAD_AUTHOR", "0").split(",")
_VISITORS = itertools.count(1)


@events.init.add_listener
def _refuse_remote_targets(environment, **_kwargs) -> None:
    """Checked once, at start, before a single request goes out (FR-008)."""
    check_target(environment.host or "")


class PublicPages(HttpUser):
    # A reader opening a page, not a scraper: the point is the service's own cost per request.
    wait_time = between(0.1, 0.5)

    def on_start(self) -> None:
        # One address per simulated visitor, as behind Caddy (TRUSTED_PROXIES defaults to loopback).
        n = next(_VISITORS)
        self.client.headers["X-Forwarded-For"] = f"10.{n >> 16 & 255}.{n >> 8 & 255}.{n & 255}"

    @task(5)
    def claim_page(self) -> None:
        # 404 is a valid answer and still costs a query, so it is not failed here.
        self.client.get(f"/claim/{random.choice(SLUGS)}", name="/claim/:slug", catch_response=False)

    @task(2)
    def author_page(self) -> None:
        self.client.get(f"/u/{random.choice(AUTHORS)}", name="/u/:id", catch_response=False)

    @task(1)
    def health(self) -> None:
        self.client.get("/healthz")
