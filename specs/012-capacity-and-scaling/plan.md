# Implementation Plan: The full backend, measured under load

**Branch**: `capacity-and-scaling` · **Date**: 2026-12-07 · **Spec**: [spec.md](spec.md) · **Decision**:
[011 — capacity and scaling](../../docs/decisions/011-capacity-and-scaling.md) · **Builds on**: decision 003
(correctness in Postgres), ADR 013 (`published_verdicts`), spec 011 (the worker's void step),
`specs/003-python-platform/capacity.md` · **Revised** 2026-12-07 after review (chain observation, delivery status,
dead-letter records, versioned claim-page keys, publisher singleton, STOP-withheld replies)

## Summary

Every claim and stake change is written once to an `events` table, in per-claim order, in the transaction that
makes it (or, for the chain, as a finalized observation). One publisher feeds Kafka (the history readers: the
status page's live push, statistics, the page-cache invalidator) and RabbitMQ (the repost task, with retries and a
dead-letter queue), tracking delivery per broker. Redis caches pages and evidence and rate-limits public pages; page
replicas use the transaction pooler. Two images, built in CI, run in a local k3d cluster from one Helm chart, with
HPA and KEDA scaling, Prometheus and Grafana, and Locust and k6 load runs that fill one table. Production stays on
the droplet, unchanged in behaviour: with no broker configured, every path works as today.

## Technical Context

**Language/Version**: TypeScript on Node 22 (`tsx`), Python 3.12.
**Primary Dependencies** (new, each to be approved, research R3): Node `@confluentinc/kafka-javascript`,
`amqplib`, `redis`, `prom-client`, `eslint`, `typescript-eslint`; Python `confluent-kafka`, `prometheus-client`.
Tools, not packages: k3d, Helm, k6. Chart dependencies: `kube-prometheus-stack`, `keda`.
**Storage**: Postgres (Supabase in production; Postgres 17 in the cluster) with one migration, `0033_events.sql`;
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

*Before Phase 0 and after Phase 1 design. Result: **blocked on one amendment**, which decision 011 already
decided; tasks T1201 is the amendment and comes before any code.*

| Principle | Effect |
|---|---|
| I. The lock is immutable | unaffected: events record changes, they never make them |
| II. Checkable by construction | unaffected: verdicts are decided exactly as before; events copy them |
| III. An outage is never a verdict | strengthened in shape: a broker outage delays delivery only, never a decision; the cache failing falls through to the database |
| IV. Speak only when spoken to | unchanged: the repost consumer runs the existing step with its reservation and caps; more consumers never mean more posts |
| V. IDs, not text | events, messages, cache keys and statistics hold ids and enums only; cached pages are the public page HTML, which already carries no post text |
| VI. Platform policy | unchanged: no new kind of post |
| VII. Boring by design | **needs the amendment**: Kafka and the cluster are not named in VII (only Redis, RabbitMQ, WebSocket); runtimes would integrate through the event log as well as a table |
| Operational constraint "exactly one instance runs" | **needs the amendment**: page replicas run without jobs (`ENABLE_JOBS=false`); the bot stays exactly one |

**The amendment (T1201, MINOR, owner approval)**: VII allows Kafka and a Kubernetes cluster on the same terms as
Redis, RabbitMQ and WebSocket (a real job, its own spec, decision 003's rules); the event log is a permitted
integration between runtimes because every event originates in a Postgres table; "exactly one instance" becomes
"exactly one bot and one settlement worker per market; page replicas run no jobs".

After design: no further violation. The design adds processes, not services with their own data: every process
uses the one database and comes from one of two images.

## Architecture: before and after

**Before**: one droplet; `vaticeno` (pages + jobs), `vaticeno-status`, `vaticeno-settle@<market>`, content timers;
every reader polls Postgres; nothing is pushed.

**After (local cluster)**:

```text
 claim pipeline (bot) ──tx──▶ claims + events ◀──observe finalized── settlement worker (1 per market, advisory lock)
                                   │
                         publisher (anti-join per broker, event_deliveries)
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
  the event in the caller's transaction. Called at: claim recorded (`src/lifecycle/claims.ts`), locked
  (`src/lifecycle/lock.ts`), judged (`src/resolve/resolver.ts` final resolution, `src/resolve/manual.ts`), corrected
  (`src/resolve/recheck.ts`, `src/cli/verdict-recheck.ts`). Zod schemas per type (contracts/events.md).
- `publisher.ts`: a singleton (Deployment with one replica and `Recreate`). Per broker, an independent loop that
  holds a session advisory lock (`events:publish:<broker>`, session pooler) for its life and publishes nothing
  without it: select up to 500 undelivered events by `pos`, send in order, write delivery rows (`delivered`, or
  `not_applicable` for the queue) as acks arrive. One broker's failure backs off that loop only. Metrics:
  undelivered count per broker, send latency.
- `kafka.ts`, `rabbit.ts`: the two clients, configured from `KAFKA_BROKERS`, `RABBITMQ_URL`; absent → the publisher
  refuses to start, and nothing else needs them.
- `reader.ts`: the shared reader loop for Node readers: ledger in `processed_events`, gap filling from Postgres (R8).
- `invalidator.ts`: group `page-cache:v1`; on `claim.judged`/`claim.corrected` drops the author's page key
  (claim pages need no deletion: their keys are versioned). Deletes first, then writes its ledger row.
- `src/cli/events-replay.ts`, `events-publish.ts`, `events-invalidate.ts`, `load-events.ts`, and a `seeds:judge`
  command in `src/cli/seeds.ts`.

### Chain events (`settle/`)

- `settle/events.py`: each pass picks the finalized block (`finalized` tag on EVM, the solidity node on Tron) and
  reads, at that block, every known stake without an end-state event, however old. For each it writes the missing
  states of the derivation table (data-model.md), each under the claim-row lock: check, then raise `event_seq` and
  insert only if absent. Called from `run_once` inside its own `try`, like the void step (a failure never stops
  settling).
- `settle/lock.py`: the life-long advisory lock (R9); `worker.main` takes it before the loop.

### Queue consumer (`src/content/repost-consumer.ts`)

Prefetch 1. Per message: ledger check; read the claim; a reply withheld by STOP (`verdict_withheld`) → final
`skipped`; run `runVerdictRepost`; a reply still expected (judged, not withheld, not yet posted) is retryable;
record the ledger row; ack. Fifth failure → `dead_letters` row, then the dead queue, then ack (contracts/events.md).

### Cache and limits (`src/cache/`)

- `redis.ts`: one client from `REDIS_URL`; absent → every helper is a no-op.
- `page-cache.ts`: get/set with 30 s TTL around the claim renderer (key `page:claim:<slug>:<event_seq>`) and the
  author renderer (`page:author:<id>`) in `src/web/server.ts`.
- `rate-limit.ts`: Fastify `onRequest` hook, fixed window per address (`RATE_LIMIT_PER_MINUTE`, default 120);
  `trustProxy` set to `TRUSTED_PROXIES` only.
- Evidence: `src/resolve/fetch.ts` checks the cache by URL hash, 10 minutes, never for X hosts.

### Database client (`src/db/client.ts`)

`DATABASE_POOLER=session|transaction` (default session). Transaction: the options proved by the PgBouncer test
(R5); config refuses it with `ENABLE_JOBS=true`.

### Export (`src/web/export.ts`)

`GET /verdicts.csv`: `sql.begin` → `cursor(500)` over `published_verdicts` → CSV lines → `stream.pipeline` into the
reply, which honours `drain`. The request's `close` aborts the pipeline, which closes the cursor and ends the
transaction; a 10-minute timer does the same.

### Status page live push (`status/live.py`)

A background thread consumes `claim-events` (group `status-live`, from latest), sets an asyncio event; a
broadcaster sends `/status.json`'s snapshot to every signed-in socket, at most once a second.

### Statistics (`stats/`, new Python package)

`consumer.py` (version N, its tables `stats_vN_*`, its ledger name `statistics:vN`), `rebuild.py` (Postgres history
to the end, then the log from 30 days back, the ledger absorbing the overlap), `metrics.py` (business gauges for
Grafana). Tables are created by the version's migration.

### Images, chart, cluster

- `deploy/docker/node.Dockerfile`, `deploy/docker/python.Dockerfile`, `.dockerignore`.
- `.github/workflows/images.yml`; `test.yml` gains `npm run lint` and the compose services for broker tests.
- `deploy/helm/vaticeno/`: `Chart.yaml` (dependencies: kube-prometheus-stack, keda), `values.yaml`,
  `values-local.yaml`, `values-prod.yaml`; templates: `web`, `bot` (Recreate), `status`, `settle` (one per market,
  Recreate), `publisher`, `invalidator`, `repost-consumer`, `statistics`, content CronJobs, `kafka`, `kafka-topic`
  Job, `rabbitmq` (+ definitions ConfigMap), `redis`, `postgres` and `pgbouncer` (local only), `anvil` and the
  escrow deploy Job (local only), `stub` (local only), migration hook Job, HPA, KEDA ScaledObjects,
  ServiceMonitors, Grafana dashboard ConfigMap, Ingress, Secrets (from a local, uncommitted values file).
- `deploy/k3d/up.sh`, `down.sh`.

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
src/events/        record.ts, publisher.ts, kafka.ts, rabbit.ts, reader.ts, invalidator.ts (+ tests)
src/cache/         redis.ts, page-cache.ts, rate-limit.ts (+ tests)
src/content/       repost-consumer.ts
src/web/           export.ts, metrics.ts; server.ts (cache, limit, routes)
src/db/            client.ts (pooler mode), schema.ts (events tables)
src/lifecycle/, src/resolve/   recordEvent calls
src/cli/           events-publish.ts, events-replay.ts, events-invalidate.ts, load-events.ts, seeds.ts
src/config.ts      KAFKA_BROKERS, RABBITMQ_URL, REDIS_URL, DATABASE_POOLER, RATE_LIMIT_PER_MINUTE, TRUSTED_PROXIES,
                   X_API_BASE, GEMINI_BASE_URL
drizzle/           0033_events.sql
settle/            events.py, lock.py, worker.py
status/            live.py, app.py, templates
stats/             consumer.py, rebuild.py, metrics.py, tests/
load/              stub/, k6/burst.js
deploy/docker/     node.Dockerfile, python.Dockerfile
deploy/helm/vaticeno/
deploy/k3d/        up.sh, down.sh
.github/workflows/ images.yml, test.yml
eslint.config.js, compose.yaml (test profile: kafka, rabbitmq, redis, pgbouncer)
```

## Delivery order

1. Amendment and approvals (constitution, dependencies).
2. Events in Postgres (migration, `recordEvent`, chain observations): safe for production alone, shippable first.
3. Publisher and readers against compose brokers (tests), then the repost consumer.
4. Cache, rate limit, pooler mode, export.
5. Images, CI, chart, k3d, singletons and lock.
6. Live status page, statistics and rebuild.
7. Metrics, dashboards, autoscalers, load runs, the table.

Each step keeps the existing suite green, and each is deployable to the droplet with no broker configured.

## Complexity Tracking

| Violation | Why needed | Simpler alternative rejected because |
|---|---|---|
| Two brokers | decision 011: a history log with independent readers and a task queue with retries are different jobs | one broker for both blurs replay (history) with retry (tasks); the decision chose both deliberately |
| More processes (publisher, three readers, consumer) | each scales or fails on its own; KEDA scales them by their own lag | folding them into the bot would make the singleton the bottleneck being measured |
| A cluster for one owner's machine | the scaling and the load numbers are the goal (constitution 2.12.0) | the droplet cannot hold it (458 MB, already swapping) |
