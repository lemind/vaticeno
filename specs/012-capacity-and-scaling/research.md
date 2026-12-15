# Research: The full backend, measured under load

Decisions behind `plan.md`. Decision 011 settles *what*; this settles *how*, with the existing code.

## R1. Where the publisher and each reader live

- **Decision**: the publisher, the page-cache invalidator and the repost consumer are TypeScript processes from the
  Node image (`src/events/`, `src/content/`). The status page's live push and the statistics reader are Python
  (`status/`, `stats/`).
- **Rationale**: the repost consumer posts to X, so it must be TypeScript (constitution VII: anything that posts
  stays TypeScript). The invalidator drops keys the Node pages wrote, so it stays on the Node side rather than
  sharing a cache between runtimes. The status page is already FastAPI. The statistics reader is operational and
  read-only toward the product, which is Python's allowed lane.
- **Alternatives**: a Python publisher (saves Node one client, but Node needs the log client for the invalidator
  anyway); everything in Node (the status page would lose its live push or gain a second server).

## R2. The "cursor" per broker is a pending row per event, not a high-water mark

- **Decision**: the transaction that writes an event also writes one `event_pending` row per broker. The publisher
  reads its broker's pending rows joined to `events`, oldest `pos` first, in batches; on an ack it deletes the
  pending row and writes the `event_deliveries` row in one transaction. Nothing stores "last position sent".
- **Rationale**: `pos` is allocated at insert, not at commit. Transaction A (`pos` 10) can commit after B (`pos`
  11); a high-water mark at 11 would skip 10 forever. A pending row becomes visible exactly when its event
  commits, so nothing can be skipped. Per claim, order is safe: the event insert follows the claim-row lock that
  allocates the sequence, so a claim's later event cannot be visible before its earlier one has committed.
- **Cost**: the pending table holds only what is not yet sent, so the query stays small however long the history
  grows. An anti-join of `events` against `event_deliveries` was rejected: it walks every delivered event on each
  pass, and Postgres cannot index "has no row in another table" (a partial index sees only its own table).

## R3. Clients

| Need | Node | Python | Why | Approved |
|---|---|---|---|---|
| Event log | `@confluentinc/kafka-javascript` | `confluent-kafka` | librdkafka on both sides: idempotent producer, `acks=all`, consumer groups, maintained by the vendor. `kafkajs` is no longer maintained | owner, 2026-12-08 |
| Task queue | `amqplib` | — | publisher confirms and `mandatory` returns; only Node touches the queue | owner, 2026-12-08 |
| Cache | `redis` (node-redis) | — | only Node reads or writes the cache | owner, 2026-12-08 |
| Metrics | `prom-client` | `prometheus-client` | the standard exposition format Prometheus scrapes | owner, 2026-12-08 |
| Lint | `oxlint` | ruff (exists) | a linter beside Prettier (decision 011); ESLint planned, but typescript-eslint does not run on TypeScript 7 | owner, 2026-12-08; oxlint 2026-12-11 |
| Live push | — | `websockets` (already installed with web3), FastAPI's WebSocket | no new server | owner, 2026-12-08 |
| Load | k6 (binary, not a package) | Locust (exists) | k6 drives bursts; Locust ramps pages | owner, 2026-12-08 |

Each is a new dependency and needs the owner's approval with this reason (constitution VII). The owner approved
every row on 2026-12-08 (T1202).

## R4. Running the brokers in the cluster: plain StatefulSets, two upstream charts

- **Decision**: Kafka (official `apache/kafka` image, KRaft), RabbitMQ (official `rabbitmq` image, pinned to a 4.x
  tag, with its Prometheus plugin), Redis, Postgres 17, PgBouncer and anvil run as plain StatefulSets or Deployments in the
  infrastructure chart `deploy/helm/vaticeno-infra/`, installed before the application chart
  `deploy/helm/vaticeno/`. `kube-prometheus-stack` and `keda` are upstream charts installed first, as releases of
  their own, not as dependencies: their CRDs (ServiceMonitor, ScaledObject) must exist before the application
  chart that uses them, and a migration hook that runs before install must find the database already up.
- **Rationale**: one chart, readable in one sitting. RabbitMQ's queues, exchanges and policies are declared in a
  definitions file the chart mounts and the broker loads at boot ("declared by the chart, not left to defaults").
  The Kafka topic is created by a post-install Job with its partition count and retention. Operators (Strimzi,
  RabbitMQ's cluster operator) add CRDs and a second control loop for a one-node local cluster; Bitnami's charts
  moved to a paid image catalogue in 2025.
- **Production values**: three Kafka brokers, replication factor 3, `min.insync.replicas` 2, written into
  `values-prod.yaml` and not applied (spec: production does not move).

## R5. The transaction pooler, locally and in production

- **Decision**: locally, PgBouncer in transaction mode stands in for Supabase's transaction pooler. A new setting,
  `DATABASE_POOLER=transaction`, changes the Node client's options and refuses `ENABLE_JOBS=true` at start: jobs
  hold session advisory locks (`src/jobs/lock.ts`).
- **Pipelining** (measured 2026-12-09, PgBouncer 1.24.1 in transaction mode): no limit is needed. With the
  client's own options (`prepare: false`, five connections), 400 concurrent queries each got their own answer, 20
  concurrent transactions each kept one server and their local settings beside 100 queries outside them, a failed
  transaction rolled back and the client went on, and a cursor read 2,500 rows in five batches
  (`tests/integration/pooler.test.ts`). `DATABASE_POOLER=transaction` therefore changes no client option; it only
  refuses session locks and jobs.
- **The export** runs its cursor inside one `begin` block, which the transaction pooler pins to one connection.

## R6. Caches and their lifetimes

- **Claim pages: versioned keys.** The key carries the claim's `row_version`, which a `before update` trigger
  raises by one on every write to the claim row, whoever writes it. `event_seq` alone was not enough: an amendment
  in the edit window, an expiry and the verdict reply change the page and write no event. A timestamp was
  rejected: `now()` is the transaction's start, so two writes can share one. A request reads `row_version`
  (one indexed row, far cheaper than the page's queries) and then the cache. An amendment, lock, expiry, verdict
  or correction is therefore fresh on the first request after it commits, with no reliance on the asynchronous
  invalidator. What lives in other tables (positions, evidence rows, handles, a void sent on chain) may lag up to
  30 seconds, the keys' lifetime.
- **Author pages: bounded staleness.** They depend on many claims, so no single version fits: 30 seconds, and the
  invalidator drops them early on `claim.judged`/`claim.corrected`.
- **Rejected**: delete-after-commit in the writer (the bot would need the cache, and a crash between commit and
  delete leaves a stale page); invalidation through the log alone (the window between commit and deletion, and an
  invalidator outage, serve stale pages).
- **Evidence pages**: 10 minutes, keyed by URL hash, never X. Longer would break the resolver's hourly re-read of
  a page that said "pending" (004 FR-016/017); 10 minutes still saves repeat fetches inside one run.
- **Nothing on disk**: Redis runs with `--save ""` and `--appendonly no`, with no persistent volume: a cache, and
  the evidence pages it holds must stay in memory only (constitution V as amended). A restart empties it.
- **Cache down**: every read falls through to the database or the network; a cache error is logged, never thrown.
- **Rate limit**: a fixed one-minute window per address, counted in the cache. A forwarded address is believed
  only from the proxies in `TRUSTED_PROXIES` (Fastify's `trustProxy` given those addresses, never `true`: Fastify
  warns that blanket trust lets any client spoof the header). Over the limit: 429. No cache configured (production) or the cache down: the window is counted in the
  process's memory, so the limit still applies; per process rather than shared, so with N page replicas one
  address may get up to N times the limit until the cache is back. An accepted degraded mode: it still stops
  one address from flooding, and production runs one process. Load runs set the
  limit high through values, otherwise one Locust host would measure the limiter.

## R7. Stubs for load runs

- **Decision**: one stub service (`load/stub/`, Python) answers the X endpoints the bot calls and the model's
  generate call with canned, valid answers, and accepts injected mentions (`POST /inject`) that k6 sends in bursts.
  The bot reaches it through two new settings, `X_API_BASE` and `GEMINI_BASE_URL`, which default to the real hosts.
- **Guard**: config refuses either override when `NODE_ENV=production`; `load/guard.py` already refuses non-local
  targets for Locust, and the k6 script carries the same check.

## R8. Consumers and sequence gaps

- **Decision**: every reader keeps a ledger of processed event ids (its own per version) and the last sequence it
  applied per claim. An event with a sequence beyond the next is not skipped or parked: the reader loads the
  missing events of that claim from the history in Postgres and applies them first.
- **Rationale**: Postgres is the source of every event, so filling from it is deterministic, and the reader never
  stalls on a gap that a broker cannot fill (a replay to the other broker, say).

## R9. Singletons

- **Bot and settlement workers**: Deployment, one replica, `strategy: Recreate`.
- **Settlement worker lock**: at start, a dedicated psycopg connection takes
  `pg_try_advisory_lock(hashtext('settle:' || network))` and holds it for life. Per network, as the outbox rows are
  split, so a stale second contract on the same network is refused too. Every pass runs on that connection: once it
  is lost the next statement fails, so at most the send in flight completes. No lock: the worker logs, waits and
  retries without sending. A dropped lock connection: the worker exits non-zero, and Kubernetes restarts it. TCP
  keepalives notice a dead peer in about a minute (UNRECONCILED). SIGTERM stops it after the pass in hand. The
  workers reach Postgres directly or through a session pooler, never a transaction pooler: there each statement
  can land on another server session, so the lock holds nothing, and advisory locks are re-entrant per session, so
  the worker cannot see this from inside. The deploy declares it instead: `DATABASE_POOLER` (default `session`),
  and the worker refuses to start under `transaction`, as the Node jobs do. Each pass also checks `pg_locks` for
  its own lock, a backstop for a session that moved, not a pooler test (ADR 016, T1256g).

## R10. Releases and migrations

- **Decision**: migrations run in a Helm `pre-install,pre-upgrade` hook Job of the application chart, from the Node
  image (`npm run db:migrate`). The hook works on a first install because the database (local) is in the
  infrastructure release, installed before, and the database Secret is created by `up.sh` (from the uncommitted
  local values file) before either release. Every migration from this feature on is expand-only in its release; a column or table is
  dropped only in a later release, after nothing reads it. `helm rollback` therefore never needs a down migration.
- The existing `-- Down:` blocks stay as documentation.

## R11. Images and CI

- **Decision**: `deploy/docker/node.Dockerfile` (Node 22, `npm ci` and `node --import tsx` exactly as `deploy/deploy.sh` and the systemd
  units run it today; `tsx` is a dev dependency, so dev dependencies stay in the image) and
  `deploy/docker/python.Dockerfile` (Python 3.12, extras `status,settle,stats`, contracts' ABIs). A new workflow,
  `images.yml`, builds both on every push to main, tags them with the commit, and pushes to `ghcr.io`. On pull
  requests it builds without pushing. The local cluster can import locally built images instead (`k3d image
  import`), so the quickstart needs no registry login.

## R12. Retry delays: one delay queue per attempt (a departure from decision 011's wording)

- **Decision**: four delay queues with a fixed TTL each (30 s, 2, 10, 30 minutes). On a failure the consumer
  publishes a copy to the delay queue for its attempt, then acks. The attempt is counted in Postgres
  (`task_attempts`), raised on every receipt: decision 011 counted it from `x-death`, but RabbitMQ 4 no longer
  updates `x-death` on a message a client republishes (4.0.1 release notes), so that count resets every cycle.
- **Rationale**: decision 011 lists one delay queue whose `x-message-ttl` changes by attempt. A queue's TTL is one
  value, and a per-message TTL in one queue expires only from the head, so a 30-minute retry would hold every
  30-second retry behind it. One queue per delay keeps each queue's TTL constant.
- **Alternatives**: the delayed-message plugin (not in the official image; an extra plugin to maintain); one queue
  with a constant TTL (no growing delay).
- Decision 011's text was updated to match on 2026-12-07.

## R13. Reading chain state at the finalized block

- **Decision**: read the finalized block's number once per pass and pin every EVM call to it; on Tron read
  through the solidity node and fetch the solidified block after the reads.
- **Why it may fail**: Base and Arbitrum finalize about 15–40 minutes behind the head; non-archive nodes often
  keep state for only the last ~128 blocks, and Arbitrum's blocks are a quarter second.
- **Measured 2026-12-08 (T1211g)**: every configured endpoint serves it. `eth_call` (a token's `totalSupply`)
  at the finalized block and at 2,000 blocks before it answered on `mainnet.base.org` (finalized 6,014 blocks
  behind the head), `arb1.arbitrum.io/rpc` (4,386 behind), `sepolia.base.org`, `base-sepolia-rpc.publicnode.com`
  and `sepolia-rollup.arbitrum.io/rpc`. On Tron, `walletsolidity/triggerconstantcontract` answered on
  `api.trongrid.io` and `nile.trongrid.io`, their solidified block 19 behind the head. One measurement: a provider
  may change its pruning, which the step reports as `events.state_unavailable`.
- **If they do not**: the events step stops for the pass and says so; settlement is untouched. The fix is an
  endpoint that keeps that much state, a paid choice left to the owner. Reading `latest` instead was rejected: a
  reorganisation could record a state that never became final.
