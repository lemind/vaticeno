# Tasks: The full backend, measured under load

**Spec**: `spec.md` · **Plan**: `plan.md` · Task IDs `T1201`–`T1299`. Revised 2026-12-07 after review. Tests are required where the constitution
asks (the resolver path, the posting lifecycle, the settlement worker) and where the spec's success criteria are
tests (SC-1201, SC-1204, SC-1205, SC-1207, SC-1208); elsewhere, none by default. Load runs are measurements.

## Phase 1: Setup (blocking: nothing else starts before T1201 and T1202)

- [x] T1201 Constitution amendment, MINOR 2.12.0 → 2.13.0, owner approval: VII allows Kafka and a Kubernetes cluster on Redis/RabbitMQ/WebSocket terms; the event log is a permitted integration between runtimes (events originate in Postgres); "exactly one instance runs" becomes "exactly one bot, one publisher and one settlement worker per market; page replicas and queue consumers run no scheduled jobs"; "anything that posts stays in one TypeScript process" becomes "stays in TypeScript, every post through the reservation and daily caps, whatever the number of processes"; the second runtime may lock a claim row only with a bounded lock (no network call inside, `lock_timeout` 2 s, `statement_timeout` 5 s); V gains "a cache of fetched pages from other sites, at most 10 minutes, in memory only and never X, is not storage" (owner, 2026-12-07) in `.specify/memory/constitution.md` (+ sync report, CLAUDE.md version line)
- [x] T1202 Owner approval of the new dependencies and tools in research R3, recorded with the owner's decision and date beside each row of research R3's table (JSON has no comments)
- [x] T1203 [P] `compose.yaml`: a `test` profile with Kafka (KRaft, one node), RabbitMQ (a pinned 4.x tag, management + Prometheus plugins, loading `deploy/rabbitmq/definitions.json`), Redis and PgBouncer (transaction mode, in front of the existing Postgres)
- [x] T1203a [P] `deploy/rabbitmq/definitions.json`: exchanges, `feed.post`, `feed.post.delay.1`–`.4`, `feed.post.dead`, bindings and arguments exactly as contracts/events.md, both `x-delivery-limit` values included (used by compose and the chart; moved here from T1219 so the Phase 3 tests have a queue)
- [x] T1203b [P] `.github/workflows/test.yml`: the integration job starts the compose `test` profile, so the broker tests of Phases 3–5 run in CI from the start; it installs `.[settle,stats,dev]` and runs `pytest settle stats` beside the migrated database and the brokers (the Python job keeps lint and `status load`)
- [x] T1203c [P] `pyproject.toml`: a `stats` extra (`confluent-kafka`, `prometheus-client`, as approved in T1202) and `prometheus-client` in `status`; `stats/__init__.py`
- [x] T1204 [P] `src/config.ts`: `KAFKA_BROKERS`, `RABBITMQ_URL`, `REDIS_URL`, `DATABASE_POOLER`, `RATE_LIMIT_PER_MINUTE`, `TRUSTED_PROXIES`, `X_API_BASE`, `GEMINI_BASE_URL`, `METRICS_PORT`, `EXPORT_MAX_CONCURRENT`, `X_TOKEN_KEY` (32 bytes, base64) with Zod; refuse `DATABASE_POOLER=transaction` with `ENABLE_JOBS=true`, and make every session advisory lock (`src/jobs/lock.ts` and its callers: the publisher, the X token refresh, the content jobs) throw before locking when `DATABASE_POOLER=transaction` (a test), and either base override with `NODE_ENV=production`; `.env.example` and `src/config.test.ts`
- [x] T1205 [P] `src/x/client.ts`, `src/x/oauth.ts`, `src/llm/client.ts`: read the base URLs from config (defaults unchanged)

## Phase 2: Foundational — events in Postgres (blocks US1–US8; shippable to production alone)

- [x] T1206 `drizzle/0033_events.sql` (+ journal, `-- Down:`) per data-model.md: `claims.event_seq`, `claims.row_version` and its `before update` trigger, `events` (with `schema_version`, nullable `occurred_at`, `observed_at`), `event_deliveries` (with `status`), `event_pending`, `processed_events` (with `outcome`), `task_attempts`, `stats_v1_author`, `stats_v1_daily` (with `stakes_settled`, `stakes_expired`), `stake_watch`, CHECKs, the new `stats_rw` role, and every grant of data-model's role table each with its RLS policy; mirror in `src/db/schema.ts`; truncate lists in `tests/integration/helpers.ts` and `settle/tests/test_worker.py`
- [x] T1207 `src/events/record.ts`: `recordEvent(tx, claimId, type, facts, occurredAt)` with per-type Zod schemas from contracts/events.md and `schema_version` 1; raises `event_seq` under the row lock; inserts the event's two `event_pending` rows
- [x] T1208 [US1] `tests/integration/events.test.ts` (written before T1209): a recorded, locked, judged and corrected claim yields four events with seq 1–4 and the facts of the contract; a rolled-back change yields none; two concurrent transactions on one claim get consecutive seqs in commit order; no field holds post text
- [x] T1209 [US1] Call `recordEvent` in `src/lifecycle/claims.ts` (recorded), `src/lifecycle/lock.ts` (locked), `src/resolve/resolver.ts` and `src/resolve/manual.ts` (judged), `src/resolve/recheck.ts` both writers (corrected)
- [x] T1210 [US1] `settle/tests/test_events.py` (written before T1211), on anvil started by the test itself as `settle/tests/test_worker.py` does (Foundry is already in CI; the cluster's anvil of T1234 is not needed): settle, pay, void, refund, expire → one event per state at the finalized block; a second pass leaves both the event count and `claims.event_seq` unchanged; a third party's `payout()` long after the hold is recorded; every row of the data-model derivation table, including `Refunded` with outcome `Void` → settled and refunded at `settledAt`, and `Refunded` with outcome `None` → matched and refunded with no time; a database error in the step never stops `finish_stakes`; 1,000 unfinished stakes with a batch of 200 → every stake read within 5 passes, the oldest-read first, the list kept across a restart; an observation written as `settle_rw` raises `claims.row_version` (the trigger needs no extra grant)
- [x] T1211a [US1] `src/cli/events-backfill.ts` (`npm run events:backfill`): for every claim with `event_seq = 0`, the events its rows show (recorded, locked, judged, each corrected) in order, at their original times, `facts.backfilled = true`; `tests/integration/backfill.test.ts`: a judged-then-corrected claim gets four events and author statistics built from them match its published verdict; a rerun writes nothing; `deploy/deploy.sh` runs it after `npm ci` and before any service restarts, so no live event comes first
- [x] T1211 [US1] `settle/events.py` (the finalized block's number read once per pass and every EVM call pinned to it; on Tron the solidity node, the block fetched after the reads; a node without that state ends the step for the pass, logged as `events.state_unavailable`; the claim-row transaction bounded by `lock_timeout` 2 s and `statement_timeout` 5 s with no chain call inside; new stakes listed from each claim's `stakesOf` at the same block until it is an hour past the deadline (`settlement_outbox.stakes_listed_at`); unfinished stakes from `stake_watch` in batches of `EVENTS_STAKES_PER_PASS` (200), least recently read first, no time horizon; the derivation table; claim-row lock, check, then raise and insert the event and its two `event_pending` rows only when absent) and its call in `settle/worker.py` `run_once`, inside its own `try`
- [x] T1211g [US1] Measure, with free read-only calls, whether each network's configured RPC (`deploy/network-on.sh`: Base, Arbitrum One, Tron, and their testnets) serves `eth_call` at the finalized block number; record the result in research.md R13 and replace its UNRECONCILED label; a network that does not needs a full-history endpoint, which is the owner's decision (cost)

### The bot's memory in Postgres (FR-1224, FR-1225; the mention lifecycle: tests first)

- [x] T1211b `drizzle/0034_bot_state.sql` (+ journal, `-- Down:`) per data-model.md: `ingest_state`, `replied_mentions`, `reply_log`, `mention_stops`, `pending_quotes`, `x_token` (one table per field of the file; `processed_mentions` could not be filled from it), CHECKs, RLS on with no policies; mirror in `src/db/schema.ts`; truncate lists in `tests/integration/helpers.ts`
- [x] T1211c `tests/integration/bot-state.test.ts` (before T1211d–e): a poll, a restart with an empty `.state/` directory, then the same mentions again → no second reply, the cursor kept; a STOP survives the restart; the 24-hour reply cap counted from `reply_log`; a failing mention and a waiting quote keep their attempts and next time; two processes refreshing at once make one X call and both use the new token; the `x_token` row holds no token in clear; a wrong `X_TOKEN_KEY` fails loudly, never posts; after a run on the tables, today's file reader reads mirror files equal to the tables (rollback)
- [x] T1211d `src/ingest/state.ts`: `readIngestState`/`writeIngestState` on the tables, the database now their first argument, same call sites in `src/bot/mentions.ts`; every write also rewrites `.state/ingest.json` in today's format (the rollback mirror, removed by a later release)
- [x] T1211e `src/x/oauth.ts`: `loadToken`/`saveToken` on the `x_token` row, AES-256-GCM via `node:crypto`, `key_id`; refresh under the existing advisory lock with the row locked; every save also rewrites `.state/x-oauth.json` as today (the rollback mirror); `src/x/oauth.test.ts` for seal and open
- [x] T1211f `src/cli/state-import.ts` (`npm run state:import`): files into empty tables, refuses otherwise; `--replace` for going forward after a rollback; `docs/server.md`: set `X_TOKEN_KEY`, deploy, import, restart; a rollback needs no step
- [x] T1211i Review of T1211b–f (2026-12-09): the mirror never blocks a reply (alert instead); the token refresh holds no transaction while X answers, retries its row write and keeps the pair in the file if it still fails; files newer than the tables (a rollback ran) stop the bot until `--replace`; `--replace` with a missing file changes nothing; a reply that provably never left is retried on the mention ladder; `poc:auth` checks the key before X and closes the pool; an unreadable login skips the poster; waiting quotes keep their order; one `Tx` type; docs (CLAUDE.md, server, setup, architecture) match

- [ ] T1211h Before the first deploy of each pull request of this feature: raise the minor version in `package.json` and add its dated `CHANGELOG.md` entry; later deploys of the same pull request keep the version and edit the entry in place (CLAUDE.md, Versions and Changelog)

**Checkpoint**: deployable to the droplet; the existing suite passes; events accumulate, undelivered (SC-1209); the bot's memory survives a restart on an empty disk (SC-1210).

## Phase 3: User Story 1 — every fact reaches every reader, whatever crashes (P1)

**Independent test**: crash test of SC-1201 against compose brokers.

- [x] T1212 [US1] `tests/integration/publisher.test.ts` (before T1213–T1216): every event goes to Kafka in `pos` order; only a listed author's `claim.judged` goes to RabbitMQ, every other event (an unlisted author's verdict included) is `not_applicable` there; Kafka down → RabbitMQ still delivered, Kafka catches up in order; an unroutable task is not marked delivered; an event committed out of order (tx A `pos` 10 after tx B `pos` 11) is still sent; a second publisher started beside the first publishes nothing while the first holds its locks
- [x] T1213 [P] [US1] `src/events/kafka.ts`: idempotent producer, `acks=all`, key `claimId`, header `event-id`; consumer factory
- [x] T1214 [P] [US1] `src/events/rabbit.ts`: confirm channel, `mandatory`, persistent; returned messages surfaced as errors
- [x] T1215 [US1] `src/events/publisher.ts` + `src/cli/events-publish.ts` (`npm run events:publish [--broker]`): a session advisory lock per broker held for life, its broker's `event_pending` rows by `pos`, batches of 500, pending row deleted with the delivery row written in one transaction, `delivered`/`not_applicable` rows, routing a listed author's `claim.judged` (`FEED_SHOW_AUTHOR_IDS`) to `feed.post` with `message-id` = the event id, independent backoff per broker, metrics hook points wired in T1237
- [x] T1216 [US1] `src/events/reader.ts`: ledger in `processed_events` in the effect's transaction; gap filling from Postgres (R8); a malformed envelope is logged, ledgered as `rejected` and counted, never guessed at; `tests/integration/reader.test.ts`: a duplicate acts once, a gap is filled before the later event, a rejected event does not hold up the claim's next one
- [x] T1217 [US1] `src/cli/events-replay.ts` (`npm run events:replay -- --broker … [--from] [--to]`): for one broker, deletes the `delivered` rows with `delivered_at` in `[from, to)` and inserts their pending rows in one transaction, leaves `not_applicable` rows, prints the count; a test that a chain event with no `occurred_at` is replayed
- [x] T1218 [US1] `tests/integration/crash.test.ts`: 1,000 changes with the publisher crashing at random points (before a send, after a send and before its mark) and the log refusing for stretches, against the compose Kafka; a reader killed and restarted reads every copy again → each event applied once, in per-claim order (SC-1201, Node half; ~2 min)
- [ ] T1218a [US1] `settle/tests/test_crash.py`: stake changes on anvil with the settlement worker killed at random points → each stake event once, in per-claim order (SC-1201, Python half); and the broker containers themselves stopped and started during the Node crash run

## Phase 4: User Story 5 — reposts through a work queue with retries (P2, posting lifecycle: tests first)

- [x] T1219 [US5] (moved to T1203a)
- [x] T1220 [US5] `tests/integration/repost-consumer.test.ts`, on the pinned RabbitMQ 4.x: five failed deliveries → exactly one `task_attempts` row with `dead_at`; a task whose post is recorded but whose consumer crashes before every ack is acked on the next delivery, never dead-lettered; also when the consumer is killed between dead-lettering and acking (two physical copies allowed); attempts counted in `task_attempts`, a consumer that crashes on every delivery still reaches the dead queue; a message read from `feed.post.dead` and requeued is kept; a claim with `verdict_withheld = 'stopped'` → skipped at once, never retried or dead-lettered; a repost X refuses → skipped, never retried; a missing or uncertain verdict reply waits, then is posted, or ends `skipped` after the last delay, never dead; three consumers and ten tasks never pass the daily cap; a crash after posting and before ack does not post twice; delays shortened by a test-only setting
- [x] T1221 [US5] `src/content/repost-consumer.ts` + `npm run content:consume`: prefetch 1, ledger `repost:v1` checked first (a finished task is acked, never counted), then attempts raised in `task_attempts`, the results of contracts/events.md (STOP-withheld → skipped; reply not posted or uncertain → wait, then skipped; repost failed → skipped; error → retry, fifth → dead), runs `runVerdictRepost` from `src/content/verdict-run.ts`, `dead_at` before the dead queue
- [x] T1222 [US5] (folded into T1215: the routing is part of the publisher)
- [x] T1222a Review of T1212–T1221 (2026-12-09): a failed verdict repost is one try (a retry took the next verdict); a reply marked with no post id waits rather than ends; backfilled verdicts are never tasks; a returned task fails the pass so the publisher backs off; each sink (re)connects on its own and one loop's death stops the other before the sinks close; the publisher's pause no longer leaks abort listeners; the consumer stops cleanly; an unreadable event fills the gap below it first; Node pinned `22.x`, the broker clients pinned exactly

## Phase 5: User Story 6 — pages fast and correct under load (P2)

- [x] T1223 [P] [US6] `src/cache/redis.ts`: one client; absent or failing → helpers are no-ops that log
- [x] T1224 [US6] `src/cache/page-cache.ts` around the claim renderer (key with the claim's `row_version`) and the author renderer in `src/web/server.ts` (30 s, `x-cache` header; wager pages untouched)
- [x] T1225 [US6] `src/events/invalidator.ts` + `src/cli/events-invalidate.ts`: group `page-cache:v1`, drops the author's key on `claim.judged`/`claim.corrected`, delete before ledger; `tests/integration/page-cache.test.ts`: with the invalidator stopped, an amendment, a lock, an expiry, a verdict, a verdict reply and a correction are each served on the first request after commit (SC-1205); two writes in one millisecond give two keys; the author page within 30 s; the cache down serves from the database
- [x] T1226 [P] [US6] `src/cache/rate-limit.ts`: Fastify `onRequest`, fixed window per address, 429 with `retry-after`; counted in Redis, or in process memory when no cache is configured or it is down (the limit always applies); `trustProxy` = `TRUSTED_PROXIES` in `src/web/server.ts`; a test that a forwarded header from an untrusted socket is ignored
- [x] T1227 [P] [US6] Evidence page cache in `src/resolve/fetch.ts`: 10 minutes by URL hash, never X hosts; a test in `src/resolve/fetch.test.ts` that an X URL is never cached
- [x] T1228 [US6] `tests/integration/pooler.test.ts` against PgBouncer: concurrent queries, a transaction and a cursor on one client with the transaction setting; then `src/db/client.ts` `DATABASE_POOLER` options (R5, the UNRECONCILED pipelining point closed by this test: no limit needed, the client options unchanged)
- [x] T1228a Review of T1222a–T1228 (2026-12-09): a channel the broker closes alone ends the handle, so the publisher reconnects and the consumer exits for a restart (also a broker cancel); a failed channel open closes its connection; an evidence copy read before the resolver's run is read again, so the second read before money moves is a real re-read and absence evidence is never refused for a stale copy; an unreadable cached page is a miss; one Redis client per process; cache failures logged once a minute, the node-redis workarounds tagged HACK; a missing claim is one query; load runs send one forwarded address per user and raise the limit

## Phase 6: User Story 2 — the system runs from built images in a local cluster (P1)

- [x] T1229 [P] [US2] `deploy/docker/node.Dockerfile`, `deploy/docker/python.Dockerfile` (extras `status,settle,stats`, contract ABIs), `.dockerignore` excluding `.env*`, `.state/`, `.git`, `node_modules/`, `.venv/`, `fixtures/replay/`; a CI step that fails when an image holds any of them
- [x] T1230 [P] [US2] `.github/workflows/images.yml`: build both on pull requests, build and push to `ghcr.io` tagged with the commit on main
- [x] T1231 [US2] `settle/lock.py` + `settle/worker.py` `main`: life-long advisory lock per network (R9), every pass on the lock's own session; `settle/tests/test_lock.py`: two workers on one market, only one sends; a dropped lock connection exits non-zero
- [x] T1232 [US2] Chart skeletons: `deploy/helm/vaticeno-infra/` and `deploy/helm/vaticeno/`, each with `Chart.yaml` (no chart dependencies), `values.yaml`, `values-local.yaml`, `values-prod.yaml` (infra: 3 Kafka brokers, RF 3, `min.insync.replicas` 2; not applied)
- [x] T1233 [US2] Chart workloads: `web` (`ENABLE_JOBS=false`, `DATABASE_POOLER=transaction`), `bot` (Recreate, one replica), `publisher` (Recreate, one replica, session pooler), every other workload and the CronJobs with `DATABASE_POOLER=session` set explicitly, `status`, `settle` per market (Recreate), `invalidator`, `repost-consumer`, `statistics`, content CronJobs matching the systemd timers, Ingress; every workload that calls X gets the stub's base URL and stub credentials, and `X_TOKEN_KEY` from the Secret; no workload mounts a state volume (the memory is in Postgres)
- [x] T1234 [US2] `deploy/helm/vaticeno-infra/` templates: `kafka` StatefulSet + topic Job (6 partitions, 30 days), `rabbitmq` with the definitions ConfigMap, `redis` (`--save ""`, `--appendonly no`, no persistent volume); local only: `postgres` 17 (`max_connections` 60, as production), `pgbouncer`, `anvil` + escrow deploy Job, `stub`
- [x] T1235 [US2] Migration hook Job in `deploy/helm/vaticeno/` (`pre-install,pre-upgrade`, Node image, `npm run db:migrate` then `npm run events:backfill`, before any new pod starts); the expand-only rule written in the chart's README
- [x] T1236 [US2] `deploy/k3d/up.sh`, `down.sh`: create the cluster, build and import images, create the Secrets from the uncommitted local values file, install `keda` and `kube-prometheus-stack` as upstream releases, then `vaticeno-infra` (waiting until ready), then `vaticeno` (its migration hook finds the database), seed 200 claims; quickstart step 1 passes on a clean machine (step 2 needs Phases 7–9 and is checked at the end of Phase 9)
- [x] T1236a [US2] Rendered and brought up on this machine (2026-12-09): k3d 5.8.3, Helm 3.18.4, kubectl in `~/.local/bin`; keda 2.17.2 and kube-prometheus-stack 75.15.1 install as pinned. Fixed on the way: `NODE_ENV=development` and `LLM_MODE=live` locally (config refuses stub URLs under production; the image has no recordings), the status hash quoted in `local.env`, RabbitMQ definitions mounted file by file, anvil with a 2-second block time (the worker reads at `finalized`), the cluster API on 127.0.0.1, `K3D_PORT` when 8080 is taken. The `stub` (T1241) and `statistics` (Phase 9) workloads join the charts with their code; `src/cli/seed-claims.ts` (local databases only) seeds 200 claims locked as the lock job locks them; `LISTEN_HOST` lets a pod listen beyond loopback
- [x] T1236b [US2] Review of T1229–T1236: the settle lock per network (as the outbox rows are split), every pass on the lock's session, TCP keepalives, SIGTERM stops after the pass in hand (PID 1 in a pod); the repost consumer reads its config before the broker; the escrow deploy resumes after the token; stub X feed credentials in the local Secret

## Phase 7: User Story 3 — one table of measured numbers (P1)

- [x] T1237 [P] [US3] `src/web/metrics.ts` (`prom-client`): pages — request rate and duration histogram per route; workers — messages processed per second, processing duration histogram, lag; publisher — undelivered per broker; served on a listener of its own at `METRICS_PORT` in each Node process, never the public port; unset → no listener (a test)
- [x] T1238 [P] [US3] Python metrics (`prometheus-client`) in `status/app.py`, `settle/worker.py`, `stats/`, each on its own `METRICS_PORT` listener, outside `/status` and its sign-in; unset → none
- [x] T1239 [US3] Chart: ServiceMonitors, the RabbitMQ and Kafka metrics, the "Vaticeno load" Grafana dashboard ConfigMap (req/s, p95, replicas, queue depth, queue lag, consumer lag, dead letters, scale events, memory of each broker, Redis and Prometheus)
- [x] T1240 [US3] Chart: HPA for `web` (1–4, CPU); KEDA ScaledObjects for `repost-consumer` (1–3, queue depth) and `statistics`/`invalidator` (1–6, consumer lag)
- [x] T1241 [P] [US3] `load/stub/` (FastAPI): the X endpoints the bot calls, the model's generate call, `POST /inject`, `GET /stats`; refuses to start outside the cluster profile
- [x] T1242 [P] [US3] `load/k6/burst.js` (mention bursts through the stub; non-local target refused) and `src/cli/load-events.ts` (`npm run load:events`), plus `seeds:judge` in `src/cli/seeds.ts`
- [x] T1243 [US3] Run the load scenarios of quickstart step 4 at 1–4 web replicas and under event bursts, with the local Postgres at `max_connections` 60 (production's, read 2026-12-06) and PgBouncer's pool sizes set to production's once read (UNRECONCILED until then, labelled in the table); repeat the page runs with a larger pool per process (decision 011, lever 3); run one broker down for an hour while the other carries a steady load (SC-1202); record the table (machine, date, replica count, pool size, req/s, p95, queue lag, consumer lag, scale-up time, peak memory per broker, cache and Prometheus, the database limit point) in `specs/003-python-platform/capacity.md` (SC-1203)
- [x] T1242a [US3] As built (2026-12-09): lag in time is `vaticeno_event_age_seconds` per reader, lag in messages comes from `kafka-exporter` (UNRECONCILED pin); the metrics listener opens only in the three long-running workers, the web process, status and settle (a `kubectl exec` beside them would take the port); PodMonitors rather than ServiceMonitors, found through `podMonitorSelectorNilUsesHelmValues=false`; KEDA reaches the brokers by namespace-qualified names; the bot pod keeps `.state` in memory for the mirror and the stub token's `state:import`; the stub allowlists its 20 synthetic authors and lifts the reply caps in the local values only; stub ids are time-based like X's; seeds carry their post id as their only version so the lock job locks them. `statistics` metrics and its ScaledObject join with Phase 9

## Phase 8: User Story 4 — the owner's status page updates live (P2)

- [x] T1244 [US4] `status/live.py`: Kafka consumer thread (group `status-live`, from latest), coalesced broadcaster, a 30-second refresh for the dead-letter count read from `task_attempts` (`dead_at` set); `WS /live` in `status/app.py` behind the sign-in cookie (4401 otherwise), the `Origin` checked against `STATUS_ORIGIN` (4403 otherwise), the session re-checked before every snapshot
- [x] T1245 [US4] `status/templates/`: open `/live`, show "stale" on close, reconnect with backoff
- [x] T1246 [US4] `status/tests/test_live.py`: unsigned socket refused; a foreign `Origin` refused; a socket closed once its session is signed out; a published event yields a snapshot within 5 s (SC-1206)
- [x] T1246a [US4] As built (2026-12-10): the socket is accepted, then closed with 4401/4403, so the page can read the code; signing out ends every session (in memory); the script runs only where `STATUS_ORIGIN` is set and swaps in a fresh render of the page; the snapshot carries `dead_letters`. Checked against the compose Kafka: an event reached the page in 0.02 s, and none came in 5 s without one

## Phase 9: User Story 7 — statistics as a rebuildable view (P3)

- [ ] T1247 [US7] `stats/consumer.py` (version N, tables `stats_vN_*`, ledger `statistics:vN`, gap filling from Postgres, a new group from the earliest offset, connects as `stats_rw`, daily counts by `coalesce(occurred_at, observed_at)`)
- [ ] T1248 [US7] `stats/rebuild.py`: Postgres history, then the log from 30 days back, "caught up"; migration creating `stats_v2_*` only when a version 2 is introduced
- [ ] T1249 [US7] `stats/tests/test_rebuild.py`: the test creates `stats_v2_*` as `like stats_v1_* including all` (a real version 2 brings its own migration); version 2 built from nothing equals version 1 row for row (SC-1208); a replay to one broker leaves version 1 unchanged

**Checkpoint**: quickstart steps 2 and 5 pass in the local cluster.

## Phase 10: User Story 8 — verdict history export (P3)

- [ ] T1250 [US8] `src/web/export.ts` + `GET /verdicts.csv` in `src/web/server.ts`: one transaction on a one-connection pool of its own, `cursor(500)` over `published_verdicts`, `stream.pipeline` honouring `drain`; rate-limited; `EXPORT_MAX_CONCURRENT` (default 1) per process, `429` beyond
- [ ] T1251 [US8] `tests/integration/export.test.ts`: 100,000 seeded verdicts to a slow reader, complete file, heap within 10% of idle (SC-1207); a client that disconnects mid-file leaves no open transaction (`pg_stat_activity`); the 10-minute cut-off, with the limit shortened by a test-only setting; a second export while one runs gets `429`, and a claim page still answers during a slow export

## Phase 11: User Story 9 — lint in CI (P3)

- [ ] T1252 [P] [US9] `eslint.config.js` (`typescript-eslint` recommended, Prettier-compatible), `npm run lint`; fix or narrowly configure existing findings without behaviour change
- [ ] T1253 [US9] `.github/workflows/test.yml`: `npm run lint` and `npm run format:check` (the broker services joined CI in T1203b)

## Phase 12: Polish

- [ ] T1254 Docs: `README.md` (local cluster), `docs/architecture/` current view, `specs/003-python-platform/capacity.md` header (decision 011 was matched to this design on 2026-12-07)
- [ ] T1255 Full suite (`npm test`, integration, `pytest settle status stats`), `deploy/deploy.sh` dry run on the droplet's shape with no broker configured (SC-1209)
- [ ] T1256 The last pull request's `CHANGELOG.md` entry finished (its version was raised at its first deploy, T1211h)

## Dependencies

- T1201, T1202 → everything. Phase 2 → Phases 3–10. Phase 3 → Phases 4, 5 (invalidator), 8, 9. T1203a → Phase 3.
- The bot's memory (T1211b–f) → Phase 6 (the bot in a pod has no disk of its own to keep).
- Phase 6 needs Phases 3–5 to have something to run; Phase 7 needs Phase 6; quickstart step 2 needs Phases 7–9.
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
