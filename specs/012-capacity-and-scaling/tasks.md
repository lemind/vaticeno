# Tasks: The full backend, measured under load

**Spec**: `spec.md` · **Plan**: `plan.md` · Task IDs `T1201`–`T1299`. Revised 2026-12-07 after review. Tests are required where the constitution
asks (the resolver path, the posting lifecycle, the settlement worker) and where the spec's success criteria are
tests (SC-1201, SC-1204, SC-1205, SC-1207, SC-1208); elsewhere, none by default. Load runs are measurements.

## Phase 1: Setup (blocking: nothing else starts before T1201 and T1202)

- [ ] T1201 Constitution amendment, MINOR 2.12.0 → 2.13.0, owner approval: VII allows Kafka and a Kubernetes cluster on Redis/RabbitMQ/WebSocket terms; the event log is a permitted integration between runtimes (events originate in Postgres); "exactly one instance runs" becomes "exactly one bot and one settlement worker per market; page replicas run no jobs" in `.specify/memory/constitution.md` (+ sync report, CLAUDE.md version line)
- [ ] T1202 Owner approval of the new dependencies and tools in research R3, recorded with reasons in `package.json`/`pyproject.toml` comments
- [ ] T1203 [P] `compose.yaml`: a `test` profile with Kafka (KRaft, one node), RabbitMQ (management + Prometheus plugins, the chart's definitions file), Redis and PgBouncer (transaction mode, in front of the existing Postgres)
- [ ] T1204 [P] `src/config.ts`: `KAFKA_BROKERS`, `RABBITMQ_URL`, `REDIS_URL`, `DATABASE_POOLER`, `RATE_LIMIT_PER_MINUTE`, `TRUSTED_PROXIES`, `X_API_BASE`, `GEMINI_BASE_URL` with Zod; refuse `DATABASE_POOLER=transaction` with `ENABLE_JOBS=true`, and either base override with `NODE_ENV=production`; `.env.example` and `src/config.test.ts`
- [ ] T1205 [P] `src/x/client.ts`, `src/x/oauth.ts`, `src/llm/client.ts`: read the base URLs from config (defaults unchanged)

## Phase 2: Foundational — events in Postgres (blocks US1–US8; shippable to production alone)

- [ ] T1206 `drizzle/0033_events.sql` (+ journal, `-- Down:`) per data-model.md: `claims.event_seq`, `events` (with `schema_version`, nullable `occurred_at`, `observed_at`), `event_deliveries` (with `status`), `processed_events`, `dead_letters`, `stats_v1_author`, `stats_v1_daily`, CHECKs, partial undelivered index per broker, RLS and grants (`settle_rw`: `INSERT, SELECT` on events and column-level `UPDATE (event_seq)` on claims with its RLS update policy, nothing more; `status_ro`; statistics role); mirror in `src/db/schema.ts`; truncate lists in `tests/integration/helpers.ts` and `settle/tests/test_worker.py`
- [ ] T1207 `src/events/record.ts`: `recordEvent(tx, claimId, type, facts, occurredAt)` with per-type Zod schemas from contracts/events.md and `schema_version` 1; raises `event_seq` under the row lock
- [ ] T1208 [US1] `tests/integration/events.test.ts` (written before T1209): a recorded, locked, judged and corrected claim yields four events with seq 1–4 and the facts of the contract; a rolled-back change yields none; two concurrent transactions on one claim get consecutive seqs in commit order; no field holds post text
- [ ] T1209 [US1] Call `recordEvent` in `src/lifecycle/claims.ts` (recorded), `src/lifecycle/lock.ts` (locked), `src/resolve/resolver.ts` and `src/resolve/manual.ts` (judged), `src/resolve/recheck.ts` both writers (corrected)
- [ ] T1210 [US1] `settle/tests/test_events.py` (written before T1211), on anvil started by the test itself as `settle/tests/test_worker.py` does (Foundry is already in CI; the cluster's anvil of T1234 is not needed): settle, pay, void, refund, expire → one event per state at the finalized block; a second pass leaves both the event count and `claims.event_seq` unchanged; a third party's `payout()` long after the hold is recorded; every row of the data-model derivation table, including `Refunded` with outcome `Void` → settled and refunded at `settledAt`, and `Refunded` with outcome `None` → matched and refunded with no time; a database error in the step never stops `finish_stakes`
- [ ] T1211 [US1] `settle/events.py` (finalized block on EVM, the solidity node on Tron; every known stake without an end state, no time horizon; the derivation table; claim-row lock, check, then raise and insert only when absent) and its call in `settle/worker.py` `run_once`, inside its own `try`

**Checkpoint**: deployable to the droplet; the existing suite passes; events accumulate, undelivered (SC-1209).

## Phase 3: User Story 1 — every fact reaches every reader, whatever crashes (P1)

**Independent test**: crash test of SC-1201 against compose brokers.

- [ ] T1212 [US1] `tests/integration/publisher.test.ts` (before T1213–T1216): every event goes to Kafka in `pos` order; only `claim.judged` goes to RabbitMQ, every other event is `not_applicable` there; Kafka down → RabbitMQ still delivered, Kafka catches up in order; an unroutable task is not marked delivered; an id committed out of order (tx A id 10 after tx B id 11) is still sent; a second publisher started beside the first publishes nothing while the first holds its locks
- [ ] T1213 [P] [US1] `src/events/kafka.ts`: idempotent producer, `acks=all`, key `claimId`, header `event-id`; consumer factory
- [ ] T1214 [P] [US1] `src/events/rabbit.ts`: confirm channel, `mandatory`, persistent; returned messages surfaced as errors
- [ ] T1215 [US1] `src/events/publisher.ts` + `src/cli/events-publish.ts` (`npm run events:publish [--broker]`): a session advisory lock per broker held for life, anti-join per broker, batches of 500, `delivered`/`not_applicable` rows, independent backoff per broker, metrics hooks
- [ ] T1216 [US1] `src/events/reader.ts`: ledger in `processed_events` in the effect's transaction; gap filling from Postgres (R8); `tests/integration/reader.test.ts`: a duplicate acts once, a gap is filled before the later event
- [ ] T1217 [US1] `src/cli/events-replay.ts` (`npm run events:replay -- --broker … [--from] [--to]`): deletes delivery rows in range, prints the count
- [ ] T1218 [US1] `tests/integration/crash.test.ts`: 1,000 changes with the publisher and each broker killed at random points → every reader holds each observable and derived event once, in per-claim order (SC-1201)

## Phase 4: User Story 5 — reposts through a work queue with retries (P2, posting lifecycle: tests first)

- [ ] T1219 [US5] `deploy/rabbitmq/definitions.json`: exchanges, `feed.post`, `feed.post.delay.1`–`.4`, `feed.post.dead`, bindings and arguments exactly as contracts/events.md, `x-delivery-limit` included (used by compose and the chart)
- [ ] T1220 [US5] `tests/integration/repost-consumer.test.ts`: five failures → exactly one `dead_letters` row, also when the consumer is killed between dead-lettering and acking (two physical copies allowed), attempts counted from `x-death`; a claim with `verdict_withheld = 'stopped'` → skipped at once, never retried or dead-lettered; a missing verdict reply is retried, then posted; three consumers and ten tasks never pass the daily cap; a crash after posting and before ack does not post twice; delays shortened by a test-only setting
- [ ] T1221 [US5] `src/content/repost-consumer.ts` + `npm run content:consume`: prefetch 1, ledger `repost:v1`, a STOP-withheld reply ends as skipped, runs `runVerdictRepost` from `src/content/verdict-run.ts`, retryable only while the reply is still expected, `dead_letters` row before the dead queue
- [ ] T1222 [US5] Publisher routes every `claim.judged` to `feed.post` with `message-id` = the event id, and records other events as `not_applicable` for the queue (`src/events/publisher.ts`)

## Phase 5: User Story 6 — pages fast and correct under load (P2)

- [ ] T1223 [P] [US6] `src/cache/redis.ts`: one client; absent or failing → helpers are no-ops that log
- [ ] T1224 [US6] `src/cache/page-cache.ts` around the claim renderer (key with the claim's `event_seq`) and the author renderer in `src/web/server.ts` (30 s, `x-cache` header; wager pages untouched)
- [ ] T1225 [US6] `src/events/invalidator.ts` + `src/cli/events-invalidate.ts`: group `page-cache:v1`, drops the author's key on `claim.judged`/`claim.corrected`, delete before ledger; `tests/integration/page-cache.test.ts`: with the invalidator stopped, a lock and a correction are each served on the first request after commit (SC-1205); the author page within 30 s; the cache down serves from the database
- [ ] T1226 [P] [US6] `src/cache/rate-limit.ts`: Fastify `onRequest`, fixed window per address, 429 with `retry-after`, open when the cache is down; `trustProxy` = `TRUSTED_PROXIES` in `src/web/server.ts`; a test that a forwarded header from an untrusted socket is ignored
- [ ] T1227 [P] [US6] Evidence page cache in `src/resolve/fetch.ts`: 10 minutes by URL hash, never X hosts; a test in `src/resolve/fetch.test.ts` that an X URL is never cached
- [ ] T1228 [US6] `tests/integration/pooler.test.ts` against PgBouncer: concurrent queries, a transaction and a cursor on one client with the transaction setting; then `src/db/client.ts` `DATABASE_POOLER` options (R5, the UNRECONCILED pipelining point closed by this test)

## Phase 6: User Story 2 — the system runs from built images in a local cluster (P1)

- [ ] T1229 [P] [US2] `deploy/docker/node.Dockerfile`, `deploy/docker/python.Dockerfile` (extras `status,settle,stats`, contract ABIs), `.dockerignore`
- [ ] T1230 [P] [US2] `.github/workflows/images.yml`: build both on pull requests, build and push to `ghcr.io` tagged with the commit on main
- [ ] T1231 [US2] `settle/lock.py` + `settle/worker.py` `main`: life-long advisory lock per network and contract (R9); `settle/tests/test_lock.py`: two workers on one market, only one sends; a dropped lock connection exits non-zero
- [ ] T1232 [US2] `deploy/helm/vaticeno/` chart skeleton: `Chart.yaml` (kube-prometheus-stack, keda), `values.yaml`, `values-local.yaml`, `values-prod.yaml` (3 Kafka brokers, RF 3, `min.insync.replicas` 2; not applied), Secrets from an uncommitted local values file
- [ ] T1233 [US2] Chart workloads: `web` (`ENABLE_JOBS=false`, `DATABASE_POOLER=transaction`), `bot` (Recreate, one replica), `publisher` (Recreate, one replica, session pooler), `status`, `settle` per market (Recreate), `invalidator`, `repost-consumer`, `statistics`, content CronJobs matching the systemd timers, Ingress
- [ ] T1234 [US2] Chart infrastructure: `kafka` StatefulSet + topic Job (6 partitions, 30 days), `rabbitmq` with the definitions ConfigMap, `redis`; local only: `postgres` 17, `pgbouncer`, `anvil` + escrow deploy Job, `stub`
- [ ] T1235 [US2] Migration hook Job (`pre-install,pre-upgrade`, Node image, `npm run db:migrate`); expand-only rule written in `docs/deploy.md` or the chart's README
- [ ] T1236 [US2] `deploy/k3d/up.sh`, `down.sh`: create the cluster, build and import images, install the chart, seed 200 claims; quickstart steps 1–2 pass on a clean machine

## Phase 7: User Story 3 — one table of measured numbers (P1)

- [ ] T1237 [P] [US3] `src/web/metrics.ts` (`prom-client`): pages — request rate and duration histogram per route; workers — messages processed per second, processing duration histogram, lag; publisher — undelivered per broker; `/metrics` in `src/web/server.ts` and each Node process
- [ ] T1238 [P] [US3] Python metrics (`prometheus-client`) in `status/app.py`, `settle/worker.py`, `stats/`
- [ ] T1239 [US3] Chart: ServiceMonitors, the RabbitMQ and Kafka metrics, the "Vaticeno load" Grafana dashboard ConfigMap (req/s, p95, replicas, queue depth, consumer lag, dead letters, scale events)
- [ ] T1240 [US3] Chart: HPA for `web` (1–4, CPU); KEDA ScaledObjects for `repost-consumer` (1–3, queue depth) and `statistics`/`invalidator` (1–6, consumer lag)
- [ ] T1241 [P] [US3] `load/stub/` (FastAPI): the X endpoints the bot calls, the model's generate call, `POST /inject`, `GET /stats`; refuses to start outside the cluster profile
- [ ] T1242 [P] [US3] `load/k6/burst.js` (mention bursts through the stub; non-local target refused) and `src/cli/load-events.ts` (`npm run load:events`), plus `seeds:judge` in `src/cli/seeds.ts`
- [ ] T1243 [US3] Run the load scenarios of quickstart step 4 at 1–4 web replicas and under event bursts; record the table (machine, date, replica count, req/s, p95, lag, scale-up time, the database limit point) in `specs/003-python-platform/capacity.md` (SC-1203)

## Phase 8: User Story 4 — the owner's status page updates live (P2)

- [ ] T1244 [US4] `status/live.py`: Kafka consumer thread (group `status-live`, from latest), coalesced broadcaster, a 30-second refresh for the dead-letter count read from `dead_letters`; `WS /live` in `status/app.py` behind the sign-in cookie (4401 otherwise)
- [ ] T1245 [US4] `status/templates/`: open `/live`, show "stale" on close, reconnect with backoff
- [ ] T1246 [US4] `status/tests/test_live.py`: unsigned socket refused; a published event yields a snapshot within 5 s (SC-1206)

## Phase 9: User Story 7 — statistics as a rebuildable view (P3)

- [ ] T1247 [US7] `stats/consumer.py` (version N, tables `stats_vN_*`, ledger `statistics:vN`, gap filling from Postgres)
- [ ] T1248 [US7] `stats/rebuild.py`: Postgres history, then the log from 30 days back, "caught up"; migration creating `stats_v2_*` only when a version 2 is introduced
- [ ] T1249 [US7] `stats/tests/test_rebuild.py`: version 2 built from nothing equals version 1 row for row (SC-1208); a replay to one broker leaves version 1 unchanged

## Phase 10: User Story 8 — verdict history export (P3)

- [ ] T1250 [US8] `src/web/export.ts` + `GET /verdicts.csv` in `src/web/server.ts`: one transaction, `cursor(500)` over `published_verdicts`, `stream.pipeline` honouring `drain`; rate-limited
- [ ] T1251 [US8] `tests/integration/export.test.ts`: 100,000 seeded verdicts to a slow reader, complete file, heap within 10% of idle (SC-1207); a client that disconnects mid-file leaves no open transaction (`pg_stat_activity`); the 10-minute cut-off, with the limit shortened by a test-only setting

## Phase 11: User Story 9 — lint in CI (P3)

- [ ] T1252 [P] [US9] `eslint.config.js` (`typescript-eslint` recommended, Prettier-compatible), `npm run lint`; fix or narrowly configure existing findings without behaviour change
- [ ] T1253 [US9] `.github/workflows/test.yml`: `npm run lint`, `npm run format:check`, and the compose test profile for the broker tests

## Phase 12: Polish

- [ ] T1254 Docs: `README.md` (local cluster), `docs/architecture/` current view, `specs/003-python-platform/capacity.md` header; decision 011 text matched to research R12 (one delay queue per attempt) after owner review
- [ ] T1255 Full suite (`npm test`, integration, `pytest settle status stats`), `deploy/deploy.sh` dry run on the droplet's shape with no broker configured (SC-1209)
- [ ] T1256 `CHANGELOG.md` entry and minor version raise in `package.json` (one per pull request)

## Dependencies

- T1201, T1202 → everything. Phase 2 → Phases 3–10. Phase 3 → Phases 4, 5 (invalidator), 8, 9.
- Phase 6 needs Phases 3–5 to have something to run; Phase 7 needs Phase 6.
- US9 (Phase 11) depends only on T1202 and can run at any time.

## Parallel opportunities

- Phase 1: T1203, T1204, T1205.
- Phase 3: T1213 and T1214.
- Phase 5: T1223, T1226 and T1227.
- Phase 6: T1229 and T1230 beside the chart work.
- Phase 7: T1237, T1238, T1241 and T1242.

## Implementation strategy

MVP is Phase 2: facts recorded once, safe in production on their own. Then US1 (delivery), US5 and US6 (the jobs
the brokers and cache do), US2 and US3 (the cluster and the numbers: the feature's goal), then US4, US7, US8 and
US9.
