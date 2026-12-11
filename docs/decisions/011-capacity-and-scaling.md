# 011 — Capacity and scaling: the full backend, measured under load

**Date**: 2026-12-02 · **Revised**: 2026-12-06, three times: Kubernetes, Kafka, sockets on the status page, the public
live page dropped; then after review (events from the chain, per-broker delivery, the web/bot split, KEDA,
queue guarantees, singletons, the transaction pooler); then the second review (chain-state observations, per-claim
sequence, broker recovery versus view rebuild, exact RabbitMQ settings); then 2026-12-07 to match spec 012's design
(attempts counted in Postgres, four delay queues, claim-page keys, no chain horizon, k6 for mentions, the bot's
memory in Postgres) · **Decided by**: the owner · **Status**: accepted, spec 012
to follow · **Relates to**: constitution VII (2.12.0), `docs/decisions/003-redis-and-rabbitmq.md`,
`specs/003-python-platform/capacity.md`

## What triggered it

Vaticeno runs one process per job on one 512 MB server, deployed by `rsync` and systemd. That carries today's
traffic. It says nothing about how the system behaves under load or how it would grow: there is no queue, no
cache, no second instance, nothing pushed live, and no load number from the server itself. The only capacity
numbers come from a laptop (`capacity.md`).

Constitution VII kept Redis and message brokers out "until justified by measurement", and decision 003 set
triggers that one server polling X never reaches. Constitution 2.12.0 dropped them: building the full backend,
running it and measuring it under load is a goal of the project.

## What gets built, and the job each does

Each piece does a real job in the product, none as a demo beside it.

| Piece | Its job in vaticeno |
|---|---|
| PostgreSQL `events` | the permanent history of facts, the one source both brokers are fed from (below) |
| Kafka: what happened | topic `claim-events`, keyed by claim, kept 30 days, read by independent consumer groups: the status page (live), a statistics consumer (author records, business metrics for Grafana), and the page-cache invalidator |
| RabbitMQ: what to do | exchange `vaticeno.tasks`; queue `feed.post` (from `claim.judged`, for authors on the owner's list) and later `verdict.reply`; retries and dead letters as below |
| WebSocket on the status page | the owner's status page (FastAPI) pushes a fresh snapshot over a WebSocket, behind the same sign-in cookie, when the Kafka log carries a change: jobs, settlements, voids, dead letters. No new dependency: FastAPI and uvicorn serve WebSocket, and `websockets` is already installed with web3 |
| Redis | a 30-second cache of claim and author pages (not wager pages), a cache of fetched evidence pages (not from X), a per-IP rate limit on public pages |
| Streams, backpressure | the verdict history exported as a stream from a Postgres cursor through `pipeline()`, honouring `drain` for slow clients |
| Docker, CI images | one image for the Node service, one for the Python services, built in CI and pushed to GitHub's registry |
| Kubernetes | the images run in a cluster; the parts that can scale do |
| KEDA | scales the queue and log consumers: RabbitMQ queue depth, Kafka consumer lag |
| Helm | one chart for the whole system; `values-local.yaml` for k3d, `values-prod.yaml` for production |
| Prometheus, Grafana | metrics from every service (req/s, p95, queue depth, consumer lag, dead letters); the load runs are read off Grafana |
| Load tests | Locust for pages (exists), k6 for bursts of mentions through the stubbed X, a burst command for events through the brokers; numbers per replica count, with the machine named |
| A linter, Prettier | a linter joins Prettier, both in CI: oxlint, as typescript-eslint does not run on TypeScript 7 (owner, 2026-12-11) |

## Events: where they come from

The `events` table holds every fact once, with its origin.

| Origin | Types | Written | Unique by |
|---|---|---|---|
| `db` | `claim.recorded`, `claim.locked`, `claim.judged`, `claim.corrected` | in the same transaction as the change | the event id |
| `chain` | `stake.matched`, `stake.settled` (outcome recorded on chain), `stake.paid` (money moved to the winner), `stake.voided` (referee or guardian), `stake.refunded` (a VOID or the timeout), `stake.expired` | by the settlement worker, when it observes the state | network, contract, stake id, state |

A chain fact cannot share a transaction with Postgres, and `payout()`, `refund()` and `expire()` can be called
by anyone. So chain events are **chain-state observations**, not a transaction history:

- **What is read.** Every pass, the worker picks one finalized block and reads, at that block, every stake it
  knows that has no end state recorded yet, however old: state, outcome and `settledAt`. A payout someone sends
  months later is still seen.
- **Finality.** Base and Arbitrum: the `finalized` block tag (final on Ethereum, minutes behind the head). Tron:
  the solidity node's confirmed state, about a minute behind. The worker's own sends still act on the latest
  block; only the events wait for finality.
- **What is written.** An event for any state not yet recorded, unique by network, contract, stake id and state,
  `ON CONFLICT DO NOTHING`, with `observed_block_number`, `observed_block_hash` and `observed_at`.
- **Earlier facts are derived.** A void or a payout changes only the state; outcome and `settledAt` stay. So a
  stake first seen `Voided` or `Paid` also yields its `stake.settled`, dated by `settledAt`.
- **What it guarantees.** Every external change is eventually captured: a crash between a transaction and its
  event loses nothing, and someone else's `payout()` is seen the same way. It does not guarantee every
  intermediate transaction, its hash or its exact time. Reading contract logs would, but needs a block cursor
  and reorg handling; not done.

Each event carries the facts as they were at the time, not only ids: the outcome, who decided, the correction's
reason code, the network and contract. It never carries X post text (INIT_SPEC §6.9).

**Order.** Each event gets a per-claim sequence number, allocated in the transaction that inserts it: the claim's
row is locked and its counter raised, so within a claim, sequence order is commit order. The worker's chain
events take the next number the same way. The publisher sends one claim's events in sequence order; a consumer
can tell a repeat (a sequence it has) from a gap (one it lacks), and waits for a gap to fill.

## Delivery: one publisher, tracked per broker

One outbox publisher feeds both brokers, with a separate cursor for each, so a Kafka outage never holds back
RabbitMQ or the other way round. Delivery is recorded per broker in `event_deliveries (event_id, broker,
delivered_at)`.

- **Kafka**: delivered when the idempotent producer gets `acks=all`. That means as many copies as the topic
  keeps: in the local cluster one broker, so one copy, and durability comes from replay out of Postgres; in a
  production cluster of three brokers, replication factor 3 and `min.insync.replicas` 2.
- **RabbitMQ**: delivered on a publisher confirm, published `mandatory`, so an unroutable message is returned,
  not dropped.
- **Duplicates**: replay and at-least-once delivery both repeat events; every consumer is idempotent by event id.

## Two different repairs: a broker, and a view

| Operation | When | What happens |
|---|---|---|
| **Broker recovery** | a broker lost data | `events:replay --broker kafka\|rabbitmq [--from <time>]` deletes the delivery rows in range and the publisher sends those events again. Existing consumers skip what they already processed; nothing is rebuilt |
| **View rebuild** | a view is lost, wrong, or changes shape | a new consumer version (`statistics:v2`) with its own consumer group, its own processed-event ledger and its own tables reads the whole history: from Postgres for what is older than Kafka's 30 days, then from Kafka. When it has caught up, readers switch to it and `v1` is dropped |

A rebuild never reuses the old consumer's ledger, which would skip every event it had already seen.

## Kafka: retention, partitions

Kafka keeps 30 days; Postgres keeps everything, so lifetime views are rebuilt from Postgres. The topic is keyed by
claim id, so one claim's events stay in one partition, in the order the publisher sent them, which is sequence
order. `claim-events` has 6 partitions, fixed. Adding partitions in place would move claims to other partitions
and break that order, so a change of count is a new topic (`claim-events.v2`), filled by a replay from Postgres,
with consumers moved over to it.

## RabbitMQ: queue type and guarantees

The exact settings, declared by the chart, not left to defaults:

| Queue | Type | Settings |
|---|---|---|
| `feed.post` (and each task queue) | quorum | `x-delivery-limit: 3`, `x-dead-letter-exchange: vaticeno.retry` (key `delay.1`), `x-dead-letter-strategy: at-least-once`, `x-overflow: reject-publish` |
| `feed.post.delay.1`…`.4` | quorum, one per attempt | `x-message-ttl` 30 s, 2, 10, 30 minutes (one fixed value per queue: a quorum queue expires from its head, so mixed delays in one queue would hold a short retry behind a long one), `x-dead-letter-exchange: vaticeno.tasks`, `x-dead-letter-strategy: at-least-once`, `x-overflow: reject-publish` |
| `feed.post.dead` | quorum | `x-delivery-limit: -1` (RabbitMQ 4 defaults to 20); read by hand |

- **The default is at most once.** Without `at-least-once` and `reject-publish`, a dead-lettered message can be
  lost. With them, it can be repeated, which consumer idempotency absorbs.
- **Counting attempts.** In Postgres, one row per task id, raised each time a consumer receives the task, so a
  crash counts too. Not the broker's `x-death`: RabbitMQ 4 no longer updates it for a message a client republishes,
  so it would reset every cycle. On the fifth failure the consumer marks the row dead, publishes the message to
  `feed.post.dead` with a confirm, then acks it. The status page counts the dead rows; it never asks RabbitMQ.
- **Acknowledgement**: a consumer acks only after its effect is recorded in Postgres.
- A test drives a task through five failures and finds exactly one dead-letter record, even when a crash leaves a
  second copy in the queue.
- **X quota**: anything that posts goes through the existing reservation and daily caps. More consumers never mean
  more posts: the caps decide, whatever the replica count.

## What scales, and how

| Part | Replicas | Scaled by | What it hits first | Measured as |
|---|---|---|---|---|
| `web`: public pages, `ENABLE_JOBS=false` | 1 → 4 | HPA on CPU | database connections (below) | req/s and p95 at 1, 2, 3, 4 replicas |
| RabbitMQ consumers | 1 → 3 | KEDA on queue depth | the X caps and quotas (posting consumers) | queue lag p95, dead-letter count |
| Kafka consumers | 1 → partitions (6) | KEDA on consumer lag | one consumer per partition per group | consumer lag p95 |
| Status page | 1 | never | — | one viewer: not a load story |
| Redis, RabbitMQ, Kafka, Prometheus | 1 | — | memory | memory under the load runs |
| `bot`: mentions, jobs, verdicts, `ENABLE_JOBS=true` | **exactly 1** | never | X and model quotas, not CPU | already: 167 mentions/s, about 60× today's need |
| Settlement workers | **exactly 1 per market** | never | the chain | — |

**The web/bot split.** Today one process, `src/web/server.ts`, serves the pages and, with `ENABLE_JOBS=true`, runs
every scheduled job. The split uses that flag: one image, two Deployments. `web` sets `ENABLE_JOBS=false` and sits
behind the Service; `bot` sets it `true`, runs one replica, and takes no page traffic.

**Singletons.** The bot and each settlement worker are Deployments with one replica and the `Recreate` strategy,
so an old and a new pod never overlap during a rollout. That is the weaker guard. The stronger one: each
settlement worker takes a Postgres session-level advisory lock per network at start, on a dedicated
connection held for its whole life, and sends nothing without it; two copies could otherwise reorder one
account's nonces. If that connection drops, the worker stops sending and exits, and Kubernetes restarts it. A
test runs two workers on one market and shows only one sends.

## The database limit, and the levers before a bigger plan

The laptop's page ceiling, about 430 req/s, is the application's own pool: five connections per process
(`src/db/client.ts`). It is not the plan's limit. Read on 2026-12-06: Supabase Postgres 17 with
`max_connections` 60, about 19 in use, reached through the **session** pooler. The pooler's own client and
backend limits per project are set by the plan and have not been read: UNRECONCILED, and a prerequisite for
scaling in production.

In order, the cheapest first:

1. **`web` replicas use the transaction pooler.** Many clients share a few server connections. It needs its own
   connection setting: no prepared statements (`prepare: false`, already set), no pipelining (the setting
   Supabase documents for Postgres.js, proved by a test before use), no session state, and a cursor only inside
   one transaction, which the streaming export must respect. The bot and the workers stay on the session pooler:
   their advisory locks are held per session (`src/jobs/lock.ts`).
2. **The Redis page cache.** A cached read never reaches Postgres. A claim page's key carries its row's version,
   raised on every write, so a correction is never served stale, even with the log down; author pages are dropped when
   `claim.judged` or `claim.corrected` arrives. Wager pages show changing offers and are never cached.
3. **A larger pool per process**, within the pooler's limits and `max_connections`.
4. **A paid compute tier or a read replica.** Last, and only when a load run shows items 1–3 are spent.

## Where it runs

- **The current server: no.** 458 MB holds today's processes and already swaps.
- **Stage 1, local: k3d** (k3s in Docker) on the owner's machine. The chart, the autoscalers, the metrics and the
  load runs live here first, at no cost. Numbers are labelled with that machine.
- **Stage 2, production: the owner decides.** k3s on one larger server (the same chart; replicas share one
  machine), or a managed cluster with two or more nodes (real horizontal capacity). Prices are UNRECONCILED.
- **Postgres stays on Supabase.** Redis, RabbitMQ, Kafka, KEDA, Prometheus and Grafana run in the cluster.
- **Deploy** changes from `rsync` to `helm upgrade` with the images CI built. `deploy/deploy.sh` stays until
  production moves.
- **Rollback**: `helm rollback` returns the application, not the database or the brokers. So every migration is
  backward compatible (expand first, contract in a later release), migrations run as a pre-upgrade Job, and a
  rollback never needs a down migration.

## Load runs

Only in the local cluster, against its own Postgres, an `anvil` chain for settlement, and stubbed X and model.
Never against production or its database: stubbing X and the model alone does not make that safe (003 FR-008).
Each run records the machine, the date and the replica count. The output is one table: requests a second and
p95 per `web` replica count; queue lag and consumer lag under a burst of events as consumers scale; how long each
autoscaler takes to add a replica; and the point where the database becomes the limit.

## Not chosen

**A public live page, with NestJS and Socket.IO.** Live updates come to the status page first, over a plain
WebSocket. A public page with rooms and presence can follow if live updates for readers become a job of their
own. JWT sign-in and class-validator went with it.

**Kafka as the full history.** Postgres already keeps it; Kafka keeps 30 days.

## Rules that still hold

From decision 003, unchanged: correctness stays in Postgres (one reply per mention, lock, verdict, caps, leases);
a broker delivers at least once, so every consumer is idempotent and anything that posts goes through the
existing reservation; the X poll stays behind any push. From the constitution: one reply per mention, no post
text stored (in Postgres, Redis, Kafka or RabbitMQ), the claim pipeline and the X client stay in TypeScript, and
every post goes through the reservation and caps however many processes run. The bot's memory (answered
mentions, STOPs, the X login, encrypted) moves from files into Postgres, so a pod's disk holds nothing.

## Open points

- A larger server or a managed cluster for stage 2, and its monthly cost.
- The pooler's client and backend limits for the current plan, read from the dashboard.

## What would reverse it

Nothing about load. A piece that turns out to be pure ceremony, with no job, is cut.
