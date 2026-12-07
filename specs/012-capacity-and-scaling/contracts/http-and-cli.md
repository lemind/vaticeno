# Contract: HTTP endpoints and commands

## Public pages (Node, `src/web/server.ts`)

| Route | Change |
|---|---|
| `GET /claim/:slug`, `/c/:slug` | the claim's `event_seq` is read first (one indexed row); the page is cached 30 s under `page:claim:<slug>:<event_seq>`, so any change to the claim is a new key and a stale page is never served. Header `x-cache: hit\|miss` |
| `GET /u/:id` | cached 30 s under `page:author:<id>`; dropped by the invalidator on `claim.judged`/`claim.corrected`; at most 30 s stale if the invalidator is down |
| `GET /claim/:slug/wager`… (wager pages) | never cached |
| every public route | rate-limited per address: over the limit → `429` with `retry-after` (seconds to the window's end). The address is the socket's, or the forwarded one only when the socket is a trusted proxy (`TRUSTED_PROXIES`: Caddy's 127.0.0.1 on the droplet, the ingress's pod CIDR in the cluster); never blanket `trustProxy` |
| `GET /verdicts.csv` (new) | streams the full published verdict history, oldest first. A client disconnect closes the cursor and ends the transaction at once; an export longer than 10 minutes is cut off and the transaction ended. Columns: `slug, deadline_at, outcome, decided_by, decided_at, corrected`. `content-type: text/csv; charset=utf-8`, chunked. Reads `published_verdicts` only (ADR 013). No post text |
| `GET /metrics` (new) | Prometheus exposition; reachable inside the cluster only (not routed by the ingress) |

## Owner's status page (Python, `status/app.py`)

| Route | Change |
|---|---|
| `WS /live` (new) | requires the existing sign-in cookie; refused with close code 4401 otherwise. Sends the same JSON as `/status.json` on connect, after each event from the log, and every 30 s (coalesced: at most one snapshot a second). The dead-letter count in it comes from the `dead_letters` table, which changes without a log event; hence the 30-second refresh |
| `GET /` | the page opens `/live`; on close it shows "stale" and reconnects with backoff; a reload always works |
| `GET /metrics` (new) | Prometheus exposition, cluster only |

## Load stub (Python, `load/stub/`, local cluster only)

| Route | Behaviour |
|---|---|
| X endpoints the bot calls (mentions, post lookup, reply, repost, token) | canned valid answers; posts are counted, not sent anywhere |
| model generate call | canned valid JSON for the contract normalizer and the resolver |
| `POST /inject` | body `{count, rate}`; queues `count` synthetic mentions that the next polls return |
| `GET /stats` | posts made, mentions served |

## Commands

| Command | Does |
|---|---|
| `npm run events:publish` | the publisher loop (both brokers; `--broker` to run one) |
| `npm run events:replay -- --broker kafka\|rabbitmq [--from <ISO time>] [--to <ISO time>]` | deletes that broker's delivery rows in range; prints the count; the publisher re-sends |
| `npm run events:invalidate` | the page-cache reader (group `page-cache:v1`) |
| `npm run content:consume` | the repost consumer for `feed.post` |
| `python -m stats.consumer --version N` | the statistics reader for version N |
| `python -m stats.rebuild --version N` | builds version N from Postgres history, then follows the log until caught up; prints "caught up" |
| `npm run seeds:judge -- --count N` | local cluster only: judges N seeded claims through the normal resolver path with stubbed evidence |
| `npm run load:events -- --count N` | local cluster only: writes N synthetic `claim.*` changes on seeded claims, each with its event, in one burst |
| `npm run lint` | ESLint over `src/`, `tests/` |
| `deploy/k3d/up.sh` / `down.sh` | creates or deletes the local cluster and installs the chart with `values-local.yaml` |
| `k6 run load/k6/burst.js` | injects mention bursts through the stub; refuses a non-local target |
