# Implementation Plan: The full backend, measured under load

**Branch**: `capacity-and-scaling` · **Date**: 2026-12-07 · **Spec**: [spec.md](spec.md) · **Decision**:
[011 — capacity and scaling](../../docs/decisions/011-capacity-and-scaling.md) · **Builds on**: decision 003
(correctness in Postgres), ADR 013 (`published_verdicts`), spec 011 (the worker's void step),
`specs/003-python-platform/capacity.md` · **Revised** 2026-12-07 after review (chain observation, delivery status,
dead-letter records, versioned claim-page keys, publisher singleton, STOP-withheld replies); again 2026-12-07
(attempts counted in Postgres, claim keys by a row version, grants per role, statistics backfill, listed authors
only, metrics port, export limits, secrets out of images, the bot's memory in Postgres with an encrypted token)

## Summary

Every claim and stake change is written once to an `events` table, in per-claim order, in the transaction that
makes it (or, for the chain, as a finalized observation). One publisher feeds Kafka (the history readers: the
status page's live push, statistics, the page-cache invalidator) and RabbitMQ (the repost task, with retries and a
dead-letter queue), tracking delivery per broker. Redis caches pages and evidence and rate-limits public pages; page
replicas use the transaction pooler. Two images, built in CI, run in a local k3d cluster from one Helm chart, with
HPA and KEDA scaling, Prometheus and Grafana, and Locust and k6 load runs that fill one table. Production stays on
the droplet, unchanged in behaviour: with no broker configured, every path works as today.

## Technical Context

**Language/Version**: TypeScript on Node 22 (`tsx`), Python 3.12. Node 22 is a requirement, not a floor: the Kafka client
(`@confluentinc/kafka-javascript` 1.6) ships prebuilt binaries only for released Node ABIs, and its source build
fails on Node 26 (measured 2026-12-09). CI, the droplet (`deploy/setup.sh`) and the images run Node 22. `.nvmrc` pins it for local work.
**Primary Dependencies** (new, each to be approved, research R3): Node `@confluentinc/kafka-javascript`,
`amqplib`, `redis`, `prom-client`, `oxlint` (not ESLint: typescript-eslint does not run on TypeScript 7, owner 2026-12-11); Python `confluent-kafka`, `prometheus-client`.
Tools, not packages: k3d, Helm, k6. Chart dependencies: `kube-prometheus-stack`, `keda`.
**Storage**: Postgres (Supabase in production; Postgres 17 in the cluster) with two migrations, `0033_events.sql`
and `0034_bot_state.sql` (the bot's memory, today in `.state/` files);
Kafka (30 days); RabbitMQ quorum queues; Redis (cache only, never a source of truth).
**Testing**: `node:test` unit and integration tests on real Postgres; integration tests against real Kafka, RabbitMQ,
Redis and PgBouncer started by `compose.yaml` (new services there, test profile); pytest for the worker's events and
lock, the statistics reader and the live push. Load runs are measurements, not tests.
**Target Platform**: a local k3d cluster (Linux, Docker). Production: unchanged droplet (`deploy/deploy.sh`).
**Project Type**: web service and workers in two runtimes, one repository.
**Performance Goals**: none set in advance: the feature's output is the measured table (spec SC-1203).
**Constraints**: X caps and the posting reservation decide every post whatever the replica count; no post text in
any store; production behaviour unchanged (SC-1209); bot and settlement workers exactly one each.
**Scale/Scope**: pages 1–4 replicas; queue consumers 1–3; log consumers up to 6 per group.

## Constitution Check

*Before Phase 0 and after Phase 1 design. Result: **passes since amendment 2.13.0** (T1201, 2026-12-08),
which decision 011 had decided.*

| Principle | Effect |
|---|---|
| I. The lock is immutable | unaffected: events record changes, they never make them |
| II. Checkable by construction | unaffected: verdicts are decided exactly as before; events copy them |
| III. An outage is never a verdict | strengthened in shape: a broker outage delays delivery only, never a decision; the cache failing falls through to the database |
| IV. Speak only when spoken to | unchanged: the repost consumer runs the existing step with its reservation and caps; more consumers never mean more posts |
| V. IDs, not text | events, messages, cache keys, statistics and the bot's memory tables hold ids, states and enums only; cached pages are the public page HTML, which already carries no post text. **The evidence cache rests on V's clarification (2.13.0)**: it keeps other sites' pages (never X) for 10 minutes, in memory only, never on disk (owner decision 2026-12-07). The X token is a secret: stored encrypted (FR-1225) |
| VI. Platform policy | unchanged: no new kind of post |
| VII. Boring by design | **amended in 2.13.0**; before it: Kafka and the cluster are not named in VII (only Redis, RabbitMQ, WebSocket); runtimes would integrate through the event log as well as a table; the repost consumers (1–3 copies) post from processes other than the bot, which VII's "one TypeScript process" forbids; the Python worker now takes a claim-row lock, so a stalled worker could hold up the TypeScript side unless the lock is bounded |
| Operational constraint "exactly one instance runs" | **amended in 2.13.0** to one bot, one publisher, one settlement worker per market: page replicas run without jobs (`ENABLE_JOBS=false`); the bot stays exactly one |

**The amendment (T1201, MINOR, owner approval)**: VII allows Kafka and a Kubernetes cluster on the same terms as
Redis, RabbitMQ and WebSocket (a real job, its own spec, decision 003's rules); the event log is a permitted
integration between runtimes because every event originates in a Postgres table; "exactly one instance" becomes
"exactly one bot, one publisher and one settlement worker per market; page replicas and queue consumers run no
scheduled jobs"; VII's "the claim pipeline, the X client and anything that posts stay in one TypeScript process"
becomes "stay in TypeScript, and every post goes through the posting reservation and daily caps, whatever the
number of processes"; VII's second runtime may lock a claim row only with a bounded lock (no network call inside
the transaction, `lock_timeout` 2 s, `statement_timeout` 5 s); V gains "a cache of fetched
pages from other sites, at most 10 minutes, in memory only and never X, is not storage".

After design: no further violation. The design adds processes, not services with their own data: every process
uses the one database and comes from one of two images.

## Architecture: before and after

**Before**: one droplet; `vaticeno` (pages + jobs), `vaticeno-status`, `vaticeno-settle@<market>`, content timers;
every reader polls Postgres; nothing is pushed.

**After (local cluster)**:

```text
 claim pipeline (bot) ──tx──▶ claims + events ◀──observe finalized── settlement worker (1 per market, advisory lock)
                                   │
                         publisher (event_pending per broker → event_deliveries)
                      ┌────────────┴─────────────┐
                Kafka claim-events          RabbitMQ vaticeno.tasks
         ┌──────────┼──────────────┐              │ feed.post ─▶ delay.1..4 ─▶ dead
   status-live  statistics:vN  page-cache:vN     repost consumer (1–3) ─▶ existing verdict-repost step
   (WebSocket)  (stats_vN_*)   (drops Redis keys)
 web (1–4, transaction pooler, Redis cache + rate limit, /verdicts.csv stream)
```

Production after this feature: the same droplet and units; the bot now writes `events` rows (cheap, one insert
per change), nobody publishes them until production moves, and the publisher then sends the backlog.

## Design

### Events (`src/events/`)

- `record.ts`: `recordEvent(tx, claimId, type, facts, occurredAt)` raises `claims.event_seq` (row lock) and inserts
  the event and an `event_pending` row for each broker named in `EVENT_BROKERS` (none on the droplet, which runs
  no publisher: owner 2026-12-14) in the caller's transaction. Called at: claim recorded (`src/lifecycle/claims.ts`), locked
  (`src/lifecycle/lock.ts`), judged (`src/resolve/resolver.ts` final resolution, `src/resolve/manual.ts`), corrected
  (`src/resolve/recheck.ts`, `src/cli/verdict-recheck.ts`). Zod schemas per type (contracts/events.md).
- `publisher.ts`: a singleton (Deployment with one replica and `Recreate`). Per broker, an independent loop that
  holds a session advisory lock (`events:publish:<broker>`, session pooler) for its life and publishes nothing
  without it: read up to 500 of its broker's `event_pending` rows by `pos`, send in order, and on each ack delete
  the pending row and write its delivery row (`delivered`, or `not_applicable` for the queue: every event but a
  listed author's `claim.judged`). One broker's failure backs off that loop only. Metrics: pending count per
  broker, send latency.
- `kafka.ts`, `rabbit.ts`: the two clients, configured from `KAFKA_BROKERS`, `RABBITMQ_URL`; absent → the publisher
  refuses to start, and nothing else needs them.
- `reader.ts`: the shared reader loop for Node readers: ledger in `processed_events`, gap filling from Postgres (R8).
- `invalidator.ts`: group `page-cache:v1`; on `claim.judged`/`claim.corrected` drops the author's page key
  (claim pages need no deletion: their keys carry the claim row's `row_version`). Deletes first, then writes its
  ledger row.
- `src/cli/events-replay.ts`, `events-publish.ts`, `events-invalidate.ts`, `events-backfill.ts` (claims older than
  the log, once), `load-events.ts`, and a `seeds:judge` command in `src/cli/seeds.ts`.

### Chain events (`settle/`)

- `settle/events.py`: each pass picks the finalized block (its number from the `finalized` tag on EVM, read once,
  then every call pinned to it; on Tron the solidity node, its block fetched after the reads) and reads, at that
  block, the next batch of known stakes without an end-state event (at most 200, least recently read first, from
  `stake_watch`), however old. A node that cannot serve that block's state
  ends the step for the pass (data-model); nothing is read from `latest` for events. For each it writes the missing
  states of the derivation table (data-model.md), each under the claim-row lock: check, then raise `event_seq` and
  insert only if absent. Called from `run_once` inside its own `try`, like the void step (a failure never stops
  settling).
- `settle/lock.py`: the life-long advisory lock (R9); `worker.main` takes it before the loop.

### Queue consumer (`src/content/repost-consumer.ts`)

Prefetch 1. Per message: ledger check first (finished → ack, nothing counted); raise `task_attempts.attempts`
(its own transaction); over 5 → dead-letter at once; read the claim; a reply withheld by STOP → final `skipped`; a reply not posted yet, or marked with no post id
(in flight or uncertain) → wait through the delays, then final `skipped`; run `runClaimVerdictRepost` for the task's
claim, once: the daily run's conditions re-checked on that claim alone, the first one failed → final `skipped:
<reason>`, a failed repost → final `skipped`, never another claim (T1256i); record the ledger row; ack. An error retries; the fifth → `task_attempts.dead_at`, then the dead queue, then ack
(contracts/events.md). A skipped task's reason is kept in `task_attempts.last_error` as `skipped: <reason>`. The queue
names are a `Topology` argument: production uses deploy/rabbitmq/definitions.json, and the tests declare their own
copy under a fresh prefix with 300 ms delays (the "test-only setting" of T1220). On SIGTERM it cancels the consumer
and waits for the task in hand before the database closes; a lost connection exits non-zero for a restart. The
publisher's sinks connect on first use and again after a failure, so a broker down at start or restarting is a
backed-off pass, never a crash of the other broker's loop.

### Cache and limits (`src/cache/`)

- `redis.ts`: one client from `REDIS_URL`; absent → every helper is a no-op. Down or slower than 250 ms → a miss,
  logged once a minute; offline commands fail at once rather than queue. It reconnects every 5 s on an unref'd
  timer, so a command-line run still ends with the cache down.
- `page-cache.ts`: get/set with 30 s TTL around the claim renderer (key `page:claim:<slug>:<row_version>`, the
  column a trigger raises on every write to the claim row) and the author renderer (`page:author:<id>`) in
  `src/web/server.ts`.
- `rate-limit.ts`: Fastify `onRequest` hook, fixed window per address (`RATE_LIMIT_PER_MINUTE`, default 120), in
  Redis when it is up, otherwise in the process's memory (production has no Redis); `trustProxy` set to
  `TRUSTED_PROXIES` only, loopback by default (on the droplet the app listens on 127.0.0.1, so every socket is
  Caddy's; without it every visitor would share one address and one limit).
- Evidence: `src/resolve/fetch.ts` checks the cache by URL hash, 10 minutes, never for X hosts. A copy read before
  the resolver's run started is read again (the second read before money moves must re-read); one Redis client per
  process (`sharedCache`), shared by the web server and every `buildDeps`.

### Database client (`src/db/client.ts`)

`DATABASE_POOLER=session|transaction` (default session). Transaction: the same client options, proved by the
PgBouncer test (R5): pipelining needs no limit. A session advisory lock on a transaction-pooled connection would be held by a server connection other
clients reuse, so every session lock (`src/jobs/lock.ts`, the publisher's, the X token refresh's) refuses to run
when `DATABASE_POOLER=transaction`, and config refuses that setting with `ENABLE_JOBS=true`. The chart sets
`DATABASE_POOLER` on every workload explicitly: `transaction` for `web` only.

### The bot's memory (`src/ingest/state.ts`, `src/x/oauth.ts`)

The two `.state/` files become the tables of data-model.md (`0034_bot_state.sql`). `readIngestState` and
`writeIngestState` take the database as their first argument and read and write the tables in one transaction
where they read and write the file today, then rewrite the file as the rollback mirror. `loadToken`/`saveToken` read and write the `x_token` row, sealed with AES-256-GCM
(`node:crypto`) under `X_TOKEN_KEY`; the refresh runs under the existing advisory lock with the row locked.
`src/cli/state-import.ts` imports the files once. On the droplet: deploy, import, restart; the files stay as a
backup. Until the import, a bot that finds a file but no row answers nothing and says so, rather than start
empty. The bot no longer reads the token file, so a root-run command can no longer take its login away.

### Export (`src/web/export.ts`)

`GET /verdicts.csv`: `sql.begin` → `cursor(500)` over `published_verdicts` → CSV lines → `stream.pipeline` into the
reply, which honours `drain`. The request's `close` aborts the pipeline, which closes the cursor and ends the
transaction; a 10-minute timer does the same. A per-process counter allows `EXPORT_MAX_CONCURRENT` exports
(default 1), answering `429` beyond it; the export's pool is its own, one connection, so pages and jobs never
wait for it. As built: a `PassThrough` sits between the cursor and the reply; the abort ends the wait for `drain`,
which rolls the transaction back. SC-1207 counts the heap and the buffers outside it (`external`). While a write waits
on the client the socket's idle timeout (30 s) is armed, and from the last fetch until the reply ends; Node counts
any byte the socket takes as progress, and a wait on the database never counts. Fastify's `preClose` aborts every
download and destroys its response (new requests get `503` by then); the pool's connection closes 20 s after the
last export. A download holds its slot until its response closes.

### Metrics

Every process that serves metrics does so on its own listener, `METRICS_PORT`, never on the public port and never
under `/status`. Unset → no listener: the droplet sets none, so production exposes nothing new (SC-1209). Node
CLIs open it only when they are long-running workers (the publisher, the invalidator, the repost consumer), so a
one-off CLI run inside a pod never collides with the worker's port. Names carry the `vaticeno_` prefix; routes are
labelled by their pattern, never the raw URL. The chart's `metricsPort` is null in `values-prod.yaml`.

### Status page live push (`status/live.py`)

A background thread consumes `claim-events` (a group of its own per process, `status-live-<random>`, from the
latest offset, committing nothing; joined on shutdown so it leaves the group at once), sets an asyncio event; a
broadcaster tells every signed-in socket "changed", at most once a second, and every 30 s without an event. Without
`KAFKA_BROKERS` only the 30 s refresh runs. The page keeps one server-side template: its script re-reads the page on
each "changed" and swaps it in, so the socket carries no snapshot. Sign-out from a sibling site's form
(`Sec-Fetch-Site: same-site`) ends no session.

### Statistics (`stats/`, new Python package)

`projection.py` (the view's rules: version N, its tables `stats_vN_*`, its ledger name `statistics:vN`), `reader.py`
(the reader step), `kafka.py` (the topic and the group), `consumer.py` (the running reader), `rebuild.py` (Postgres history
to the end, then the log from 30 days back, the ledger absorbing the overlap), `metrics.py` (business gauges for
Grafana). Tables are created by the version's migration. A new group starts at the earliest offset; claims older
than the log are covered by `events:backfill`. Connects as `stats_rw`. Daily counts use
`coalesce(occurred_at, observed_at)`.

As built (T1247–T1249, split in T1256r): `reader.py` holds the Python half of the shared reader step (`src/events/reader.ts`): the
envelope check, the ledger row in the effect's transaction under a per-claim advisory lock, and the gap filled from
`events`. Offsets are committed after the effect; a database failure seeks back to the same message after a pause,
never skipping it. `rebuild.py` refuses a version whose tables are missing, reads `events` in `(claim_id, seq)`
pages, then the log from its earliest offset to the end it had at the start, committing to the version's group, so
the reader set to that version carries on from there; a rerun resumes through the ledger. The chart's `statistics`
Deployment (`statistics.version`, `DATABASE_URL_STATS`) scales on its group's lag, 1–6; a rebuild is the Job
`stats-rebuild-vN` (`statistics.rebuild`), since KEDA's scale-in would kill one run by exec in a reader.

### Images, chart, cluster

- `deploy/docker/node.Dockerfile`, `deploy/docker/python.Dockerfile`, `.dockerignore` excluding `.env*`, `.state/`,
  `.git`, `node_modules/`, `.venv/` and `fixtures/replay/`: no secret or state ever enters an image. Cluster
  workloads get stub X credentials and `X_API_BASE` from the chart; an `.env` is never present to fall back on.
- `.github/workflows/images.yml`; `test.yml` gains `npm run lint` and the compose services for broker tests.
- Install order on an empty cluster (R4, R10): `up.sh` creates the Secrets from a local, uncommitted values file;
  installs `keda` and `kube-prometheus-stack` as upstream releases (their CRDs must exist first); then
  `deploy/helm/vaticeno-infra/` (`kafka` + `kafka-topic` Job, `rabbitmq` + definitions ConfigMap, `redis`; local
  only: `postgres`, `pgbouncer`, `anvil` + escrow deploy Job), waiting until ready; then
  `deploy/helm/vaticeno/`: migration hook Job, `web`, `bot` (Recreate), `status`, `settle` (one per market,
  Recreate), `publisher`, `invalidator`, `repost-consumer`, `statistics`, content CronJobs, the `stub` (local
  only, in the Python image), HPA, KEDA ScaledObjects, PodMonitors (pods, not Services: most workers have no
  Service), Grafana dashboard ConfigMap, Ingress. Each chart has `values.yaml`, `values-local.yaml`,
  `values-prod.yaml`; `monitoring.enabled` and `scaling.enabled` switch the operator-dependent objects, off in prod.
- Pool size: `DATABASE_POOL_MAX` (default 5), measured in `capacity.md`: pages are bound by CPU per Node process,
  not by the pool. Web pods sleep 10 s in `preStop` so a scale-in leaves the ingress before the server closes.
- `deploy/k3d/up.sh`, `down.sh`. `up.sh` writes `deploy/k3d/local.env` (ignored by git) on its first run, builds
  the escrow's bytecode with forge into a ConfigMap, and seeds claims with `npm run seed:claims`. Pods listen on
  `LISTEN_HOST=0.0.0.0` (the droplet keeps the 127.0.0.1 default); the web pods trust the pod network (traefik).
  The escrow on anvil sits at the addresses anvil's account 0 gives its first two deployments, so values name them.

### Load (`load/`)

`load/stub/` (X and model stub, R7), `load/k6/burst.js`, Locust as today, the results table in
`specs/003-python-platform/capacity.md`.

## Project Structure

### Documentation (this feature)

```text
specs/012-capacity-and-scaling/
├── spec.md
├── plan.md               # this file
├── research.md
├── data-model.md
├── quickstart.md
├── contracts/
│   ├── events.md
│   └── http-and-cli.md
├── checklists/requirements.md
└── tasks.md              # /speckit-tasks
```

### Source code (new and changed)

```text
src/events/        envelope.ts, record.ts, publisher.ts, kafka.ts, rabbit.ts, reader.ts, invalidator.ts, backfill.ts,
                   replay.ts (+ tests)
src/observability/ metrics.ts (every Node process's Prometheus metrics)
src/cache/         redis.ts, page-cache.ts, rate-limit.ts (+ tests)
src/content/       repost-consumer.ts
src/web/           export.ts; server.ts (cache, limit, routes)
src/db/            client.ts (pooler mode), schema.ts (events tables)
src/lifecycle/, src/resolve/   recordEvent calls
src/cli/           events-publish.ts, events-replay.ts, events-invalidate.ts, events-backfill.ts, state-import.ts,
                   load-events.ts, local-seed.ts, seeds.ts (`judge`)
src/ingest/, src/x/  state.ts, oauth.ts (the bot's memory in Postgres)
src/config.ts      EVENT_BROKERS, KAFKA_BROKERS, RABBITMQ_URL, REDIS_URL, DATABASE_POOLER, RATE_LIMIT_PER_MINUTE, TRUSTED_PROXIES,
                   X_API_BASE, GEMINI_BASE_URL, METRICS_PORT, EXPORT_MAX_CONCURRENT, X_TOKEN_KEY,
                   DATABASE_POOL_MAX
drizzle/           0033_events.sql … 0036_void_stuck_alert.sql
settle/            events.py, lock.py, worker.py
status/            live.py, app.py, templates
stats/             projection.py, reader.py, kafka.py, consumer.py, rebuild.py, metrics.py, tests/
fixtures/events/   envelopes.json (the envelope cases both runtimes read or reject alike)
load/              stub/, k6/burst.js
deploy/docker/     node.Dockerfile, python.Dockerfile
deploy/helm/vaticeno/, deploy/helm/vaticeno-infra/
deploy/k3d/        up.sh, down.sh
.github/workflows/ images.yml, test.yml
compose.yaml (test profile: kafka, rabbitmq, redis, pgbouncer)
```

## Delivery order

1. Amendment and approvals (constitution, dependencies).
2. Events in Postgres (migration, `recordEvent`, chain observations, backfill) and the bot's memory in Postgres:
   safe for production alone, shippable first.
3. Publisher and readers against compose brokers (tests), then the repost consumer.
4. Cache, rate limit, pooler mode, export.
5. Images, CI, chart, k3d, singletons and lock.
6. Live status page, statistics and rebuild.
7. Metrics, dashboards, autoscalers, load runs, the table.

Each step keeps the existing suite green, and each is deployable to the droplet with no broker configured.

8. Quality review fixes (below), the settlement lock first: the deploy waited for T1256f and T1256g (done 2026-12-14).

## Quality review (2026-12-14, ADR 016)

The author's assessment (`quality-review.md`: 14 mutations, a complexity scan, a change test) and an outside review
of it settled these changes. Each is a task, T1256f–T1256o.

- **Settlement lock never behind a transaction pooler** (`settle/lock.py`, `settle/worker.py`): a pooler cannot be
  detected from inside the connection (a quiet pool keeps the same backend, and a second worker routed to it gets
  the re-entrant lock too). The worker reads `DATABASE_POOLER` as the Node side does (`src/jobs/lock.ts`, research
  R5) and refuses to start under `transaction`. The deploy waits until the droplet's `DATABASE_URL_SETTLE` is read
  (host and port only) and is direct or a session pooler; a port alone proves nothing, since this repository's
  PgBouncer runs in transaction mode on 5432. Each pass also checks `pg_locks` for its lock on `pg_backend_pid()`
  and exits otherwise: a backstop for a session that moved, not detection.
- **Tests own their data** (`stats/tests/test_rebuild.py`): the rebuild test truncates the event tables
  (`events`, `event_pending`, `event_deliveries`, `processed_events`, the stats tables) inside its own rolled-back
  transaction; a `delete` would fail on the foreign keys. The order of the run can no longer change its result.
- **A repost task reposts its own claim** (`src/content/verdict-run.ts`, `src/content/repost-consumer.ts`): the
  daily run's conditions are applied to the task's claim alone, at consume time: the author still listed, the
  verdict reply posted (an id, not only a time) and inside the 7-day window, no correction, no STOP (opt-out or
  withheld reply), not reposted before, the daily cap, the spend cap, and dry run honoured. It reposts that claim
  or is skipped with the reason. The daily timer keeps choosing the newest
  verdict. Delivery rows for RabbitMQ stay one per event where it runs: filtering them by the feed's author list would
  couple recording to the feed. The consumer section above, contracts/events.md "Task queue" and the changelog
  entry are rewritten with it.
- **Settlement review fixes** (T1256p, `settlement-review.md`): a dropped transaction's nonce is reused, a void
  stuck near its hold's end alerts, each settlement row fails alone, hashes are stored before the broadcast, Tron
  settles are asked first and a top-level failure counts. No change to what is sent or when.
- **Audit fixes** (T1256q, `audit.md`): package updates; the Node image without development packages; in the
  charts, each process names its secrets, no pod carries a service account token, containers run non-root and
  read-only with no capabilities, NetworkPolicies close the stores to the web pods and the settlement workers to
  all but Prometheus, infrastructure images are pinned by digest.
- **Structure review fixes** (T1256r, `structure-review.md`): one envelope version read (1), a newer one rejected,
  shared cases for both runtimes; reader effects in the transaction or after the commit; the statistics reader in
  rules, reader step, log and runtime modules; metrics under `src/observability/`; brokers passed to `recordEvent`;
  two repost entry points.
- **Own review fixes** (T1256s, `pr-review.md`): see the task; the deploy now stops every writer around the
  backfill and starts the settlement workers on the new code (before, they kept the old code until network-on).
- **Tests that guard a lock assert on the lock**: the publisher test pauses the first holder and checks `pg_locks`
  and that the second sink is never called (mutation M5); two connections recording one stake's chain events at
  once write one set (M10).
- **A throwing Kafka handler**: one integration test that an effect throwing once is applied on the redelivery.
- **Storage growth**: bytes per event with its indexes, and per delivery and ledger row where brokers run (two
  delivery rows per event in the cluster, none on the droplet), measured locally, and production's claims per day, read
  only, projected over one and three years, into `capacity.md`.
- **Money path, independent review**: a fresh agent given only the settlement worker and escrow client, none of
  this feature's reasoning: send, unclear RPC result, resend, a transaction already on chain, correction in the
  hold, void racing payout, crash between send and record.

## Complexity Tracking

| Violation | Why needed | Simpler alternative rejected because |
|---|---|---|
| Two brokers | decision 011: a history log with independent readers and a task queue with retries are different jobs | one broker for both blurs replay (history) with retry (tasks); the decision chose both deliberately |
| More processes (publisher, three readers, consumer) | each scales or fails on its own; KEDA scales them by their own lag | folding them into the bot would make the singleton the bottleneck being measured |
| A cluster for one owner's machine | the scaling and the load numbers are the goal (constitution 2.12.0) | the droplet cannot hold it (458 MB, already swapping) |
