# Contract: HTTP endpoints and commands

## Public pages (Node, `src/web/server.ts`)

| Route | Change |
|---|---|
| `GET /claim/:slug`, `/c/:slug` | the claim's `row_version` is read first (one indexed row); the page is cached 30 s under `page:claim:<slug>:<row_version>`. Every write to the claim's row (amendment, lock, expiry, verdict, correction, verdict reply, a new event) raises `row_version` through the trigger, so the page is never stale after one. What other tables add (who joined, evidence rows, handles, a void sent on chain) shows within 30 s. Header `x-cache: hit\|miss` |
| `GET /u/:id` | cached 30 s under `page:author:<id>`; dropped by the invalidator on `claim.judged`/`claim.corrected`; at most 30 s stale if the invalidator is down |
| `GET /claim/:slug/wager`… (wager pages) | never cached |
| every public route | rate-limited per address: over the limit → `429` with `retry-after` (seconds to the window's end). The window is counted in Redis when it is configured and up, otherwise in the process's own memory, so the limit always applies (production has no Redis). The address is the socket's, or the forwarded one only when the socket is a trusted proxy (`TRUSTED_PROXIES`: Caddy's 127.0.0.1 on the droplet, the ingress's pod CIDR in the cluster); never blanket `trustProxy` |
| `GET /verdicts.csv` (new) | streams the full published verdict history, oldest first. A client disconnect closes the cursor and ends the transaction at once; an export longer than 10 minutes, or whose client takes nothing for 30 seconds (a wait on the database never counts), is cut off and the transaction ended; a shutdown refuses new downloads (`503`) and ends running ones, even one whose last lines are still queued. `HEAD` answers the GET's headers without an export. At most `EXPORT_MAX_CONCURRENT` exports run at once per process (default 1); one more → `429` with `retry-after: 60`. An export reads through a one-connection pool of its own, never the pool pages and jobs share. Columns: `slug, deadline_at, outcome, decided_by, decided_at, corrected`; `decided_by` and `decided_at` are who decided the published outcome and when: the correction's when corrected; the file is ordered by `decided_at`. `content-type: text/csv; charset=utf-8`, chunked. Reads `published_verdicts` only (ADR 013). No post text |
| `GET /metrics` (new) | Prometheus exposition on a listener of its own, port `METRICS_PORT`, never the public port. Unset (production, the droplet) → no metrics listener at all |

## Owner's status page (Python, `status/app.py`)

| Route | Change |
|---|---|
| `WS /live` (new) | requires the existing sign-in cookie; refused with close code 4401 otherwise. The handshake's `Origin` must be the status page's own (`STATUS_ORIGIN`), else 4403: the cookie is `SameSite=Lax`, which a sibling site on the same domain would still send. The session is checked again before every message; a socket whose session ended or was signed out is closed with 4401. Sends `{"hello": true}` once the socket is checked, then `{"changed": true}` after each event from the log and every 30 s (coalesced: at most one a second); it carries no snapshot, because the page re-reads its own render. The dead-letter count comes from `task_attempts` (`dead_at` set), which changes without a log event; hence the 30-second refresh |
| `GET /` | the page opens `/live` when `STATUS_ORIGIN` is set (unset, as on the droplet today: no script, the page as before); each "changed" makes it re-read and swap in its own render, one fetch at a time; a failed re-read or a close shows "stale", a close reconnects with backoff (reset only by a hello) and re-reads after it; a redirect to the sign-in reloads; a reload always works. The snapshot JSON gains `dead_letters` |
| `POST /logout` | from a signed-in owner, ends every session issued before it (in memory: a restart forgets it, the 7-day expiry still holds), so an open socket is closed with 4401 at its next snapshot; from anyone else it only clears their cookie |
| metrics (new) | not a route of the app: a listener of its own on `METRICS_PORT`, outside `/status` and its sign-in; unset (production) → none. The settlement worker the same: a metrics server only when `METRICS_PORT` is set |

## Load stub (Python, `load/stub/`, local cluster only)

| Route | Behaviour |
|---|---|
| X endpoints the bot calls (mentions, post lookup, reply, repost, token) | canned valid answers; posts are counted, not sent anywhere |
| model generate call | canned valid JSON for the contract normalizer and the resolver |
| `POST /inject` | body `{count, rate}`; queues `count` synthetic mentions that the next polls return |
| `GET /stats?after=ID` | posts made, mentions served; mentions released, answered and answered twice among ids above `ID`; mentions still pending; the newest id |
| any post id it never made | an unedited post, so a seeded claim locks as on X |

## Commands

| Command | Does |
|---|---|
| `npm run events:publish` | the publisher loop (both brokers; `--broker` to run one) |
| `npm run events:replay -- --broker kafka\|rabbitmq [--from <ISO time>] [--to <ISO time>]` | for that broker, deletes the `delivered` rows whose `delivered_at` is in `[from, to)` and makes those events pending again, in one transaction; `not_applicable` rows are left alone; prints the count; the publisher re-sends |
| `npm run events:replay -- --broker kafka\|rabbitmq --never-sent` | queues every event that broker has neither delivered nor queued, in log order: the history of a database that ran with no broker (the droplet) moved to where one runs; prints the count |
| `npm run events:backfill` | once, after migration 0033: writes the events of every claim older than the log (data-model); skips claims that have events |
| `npm run state:import [-- --replace]` | once: reads `.state/ingest.json` and `.state/x-oauth.json` into the bot's memory tables, encrypting the token with `X_TOKEN_KEY`; each file only into empty tables (`kept` otherwise), unless `--replace` (going forward again after a rollback, when the files are the newer copy); a missing file changes nothing; prints `imported`, `replaced`, `kept` or `no file` per file |
| `npm run events:invalidate` | the page-cache reader (group `page-cache:v1`) |
| `npm run content:consume` | the repost consumer for `feed.post` |
| `python -m stats.consumer --version N` | the statistics reader for version N (default: `STATS_VERSION`, else 1); `DATABASE_URL_STATS`, `KAFKA_BROKERS` |
| `python -m stats.rebuild --version N` | builds version N from Postgres history, then reads the log to the end it had at the start, committing to group `statistics:vN`; prints "caught up". Exits 1 when the version's tables are missing; tables with rows are a rebuild resumed (the version's ledger skips what it counted). Without `KAFKA_BROKERS`, Postgres only. In the cluster, the Job `stats-rebuild-vN` (`statistics.rebuild=N`) |
| `npm run seeds:judge -- --count N` | local cluster only: writes N locked seeds whose deadline has just passed and judges each now through the normal resolver path, with made-up candles (half hit, half miss); the seeds' authors are on the local repost list, so each verdict is also a RabbitMQ task |
| `npm run load:events -- --count N` | local cluster only: writes N new seeded claims, half locked, each with its `claim.recorded`/`claim.locked` events, 20 at a time, in one burst |
| `npm run lint` | oxlint over the repository, warnings fail |
| `deploy/k3d/up.sh` / `down.sh` | creates or deletes the local cluster and installs the chart with `values-local.yaml` |
| `k6 run load/k6/burst.js` | injects mention bursts through the stub and fails unless each of this run's mentions got exactly one reply; refuses a non-local target |
