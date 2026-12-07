# Feature Specification: The full backend, measured under load

**Feature Branch**: `capacity-and-scaling` · **Created**: 2026-12-07 · **Status**: Draft · **Decision**:
[011 — capacity and scaling](../../docs/decisions/011-capacity-and-scaling.md) (accepted; this is the spec it
promised)

**Input**: Vaticeno runs one process per job on one 512 MB server. That carries today's traffic but says nothing
about how the system behaves under load or how it would grow: no queue, no cache, no second instance, nothing
pushed live, and no load number from a real deployment. Constitution 2.12.0 made building the full backend,
running it and measuring it a goal. This feature builds it, runs it in a local cluster, and measures it.

## What this feature is, and is not

The pieces are named because building and running them **is** the feature (decision 011, constitution VII
2.12.0): an event log, a task queue, a cache, live pushes, container images, a cluster with autoscaling,
metrics and load runs. Each piece does a job in the product; a piece with no job is cut.

Production does not move. The droplet keeps running as today, deployed as today, until the owner chooses a
larger server or a managed cluster (decision 011, "Where it runs"). Everything that needs a broker, a cache or
the cluster runs in the local cluster only. What reaches production in this feature is only what is safe without
them: the event history in Postgres, and code that behaves exactly as before when no broker is configured.

## User Scenarios & Testing

### User Story 1 — Every fact is recorded once and reaches every reader, whatever crashes (Priority: P1)

Every change that matters (a claim recorded, locked, judged, corrected; a stake matched, settled, paid, voided,
refunded, expired) is written once to a permanent history, in order per claim, and delivered from there to the
event log and the task queue. A crash, a broker outage, or someone else calling the contract loses nothing.

**Why this priority**: every other piece reads from it. Without one source of facts, the brokers would each
carry a different story.

**Independent Test**: in the local cluster, take a claim through its life and a stake through settlement. Kill
the publisher, the settlement worker and each broker in turn mid-run. Afterwards the history holds each fact once,
in per-claim order, and each broker has received every one of them.

**Acceptance Scenarios**:
1. **Given** a claim change in the database, **When** its transaction commits, **Then** its event is in the history
   with the next per-claim sequence number, written in the same transaction; a rolled-back change leaves no event.
2. **Given** a stake whose on-chain state changed, **When** the settlement worker next reads the finalized chain,
   **Then** it records the new state once, with the block it observed; read again, nothing new is written.
3. **Given** someone other than the worker called a payout, **Then** it is recorded exactly as the worker's own.
4. **Given** a stake first seen already voided or paid, **Then** its settlement is recorded too, dated by the
   chain's settlement time.
5. **Given** the event log is down for an hour, **Then** the task queue still receives every event on time, and the
   log catches up when it returns, in order. The reverse holds too.
6. **Given** an event delivered twice, **Then** every reader acts on it once.
7. **Given** a reader that sees a gap in a claim's sequence, **Then** it fills the gap from the history before
   acting, never out of order.

---

### User Story 2 — The whole system runs from built images in a local cluster (Priority: P1)

The owner starts the whole system on their own machine in a local cluster, from images CI built, with one chart
and one values file. Public pages and the bot are separate workloads; the bot and each settlement worker run as
exactly one copy, always.

**Why this priority**: scaling and load runs need somewhere to happen; production cannot host them.

**Independent Test**: on a clean machine, one documented command brings up the cluster, installs the chart, and the
public pages, the bot (with X and the model stubbed), the status page, one settlement worker against a local
chain, the brokers, the cache and the dashboards all report healthy.

**Acceptance Scenarios**:
1. **Given** a merged change, **When** CI runs, **Then** it builds one image for the Node service and one for the
   Python services, tagged with the commit, and pushes them to the repository's registry.
2. **Given** the chart installed, **Then** page traffic reaches only the page workload, and only the bot runs
   scheduled jobs.
3. **Given** a rollout of a new version, **Then** an old and a new bot never run at the same time, nor two copies
   of one market's settlement worker.
4. **Given** two settlement workers started on one market anyway, **Then** only one sends transactions; the other
   waits, and a worker that loses its lock stops sending and exits.
5. **Given** a release with a database migration, **Then** the migration runs before the new version starts, and a
   rollback to the previous release works without undoing it.

---

### User Story 3 — The owner gets one table of measured numbers (Priority: P1)

The owner runs the load scenarios in the local cluster and gets one table: page throughput and p95 latency per
number of page replicas, queue and log lag under a burst of events as consumers scale, how long each autoscaler
takes to add a replica, and where the database becomes the limit. Every number names the machine, the date and the
replica count.

**Why this priority**: measuring under load is the stated goal of decision 011; the rest exists to be measured.

**Independent Test**: run the documented load commands against the local cluster; the table is filled from the
dashboards and recorded in the capacity document, replacing laptop-only figures where they overlap.

**Acceptance Scenarios**:
1. **Given** page load rising, **Then** page replicas grow from 1 up to 4, and the table records throughput and p95
   at each count.
2. **Given** a burst of events, **Then** queue and log consumers scale up to their limits (3 for queue consumers,
   one per log partition) and back down when the backlog clears.
3. **Given** any service, **Then** its request rate, p95, queue depth, consumer lag and dead-letter count are on the
   dashboards.
4. **Given** a load run, **Then** it touches nothing outside the local cluster: its own database, a local chain,
   stubbed X and model.

---

### User Story 4 — The owner's status page updates live (Priority: P2)

The owner's status page shows jobs, settlements, voids and dead letters as they change, without a reload, behind
the same sign-in.

**Independent Test**: with the status page open, settle a stake in the local cluster; the page shows it within
seconds.

**Acceptance Scenarios**:
1. **Given** a signed-in owner on the status page, **When** an event arrives, **Then** the page receives a fresh
   snapshot.
2. **Given** no valid sign-in, **Then** the live connection is refused.
3. **Given** the live connection drops, **Then** the page shows it is stale and reconnects; the page still works
   from a plain reload.

---

### User Story 5 — Reposts of listed authors' verdicts go through a work queue with retries (Priority: P2)

When a claim by an author on the owner's list is judged, a repost task is queued. A failing task is retried with
growing delays; after the fifth failure it lands in a dead-letter queue, once, where the status page counts it.
More consumers never mean more posts: the daily caps and the posting reservation still decide.

**Independent Test**: in the local cluster, make the repost fail five times; it appears in the dead-letter queue
exactly once and is never posted twice.

**Acceptance Scenarios**:
1. **Given** a judged claim by a listed author, **Then** one repost task is queued.
2. **Given** a task that fails, **Then** it is retried after 30 seconds, then 2, 10 and 30 minutes; the fifth failure
   puts it in the dead-letter queue exactly once.
3. **Given** three consumers and ten due tasks, **Then** no more posts are made than the daily cap allows.
4. **Given** a consumer that crashes after posting but before acknowledging, **Then** the repeat delivery finds the
   post already recorded and does not post again.
5. **Given** production with no broker configured, **Then** reposts run exactly as they do today.

---

### User Story 6 — Public pages stay fast and correct under load (Priority: P2)

Claim and author pages are served from a short-lived cache, a correction is never served stale, public pages are
rate-limited per address, and page replicas share database connections through the transaction pooler.

**Independent Test**: under load in the local cluster, correct a verdict; the claim page shows the correction on
the next request, and the database's connection count stays inside its limit at 4 page replicas.

**Acceptance Scenarios**:
1. **Given** a claim page served recently, **Then** a repeat within 30 seconds is served from the cache.
2. **Given** a claim judged or corrected, **Then** its cached pages are dropped at once.
3. **Given** a wager page, **Then** it is never cached.
4. **Given** one address over the rate limit, **Then** it gets a "too many requests" answer, and other addresses are
   unaffected.
5. **Given** the cache is down, **Then** pages are served from the database, slower but correct.
6. **Given** fetched evidence pages (never X), **Then** a repeat fetch inside the cache's lifetime is served from
   the cache.

---

### User Story 7 — Statistics are a view built from the history, and can be rebuilt (Priority: P3)

A statistics reader keeps author records and business metrics for the dashboards. If it is lost, wrong, or changes
shape, a new version rebuilds it from the whole history, older events from Postgres and newer from the log, and
readers switch to it when it has caught up.

**Independent Test**: build version 1 of the statistics; start version 2 from nothing; when it has caught up, its
tables match version 1 row for row.

**Acceptance Scenarios**:
1. **Given** a broker lost data, **When** the owner replays it for a time range, **Then** the events are sent again
   and existing readers skip what they already processed; nothing is rebuilt.
2. **Given** a new view version, **Then** it uses its own reader identity and its own record of processed events,
   never the old one's.

---

### User Story 8 — The verdict history can be exported as a stream (Priority: P3)

Anyone can download the full verdict history as one file. The server streams it from the database and slows down
for a slow client instead of holding the whole history in memory.

**Independent Test**: export a history of 100,000 seeded verdicts to a deliberately slow client; the server's
memory stays flat and the file is complete.

---

### User Story 9 — Lint joins formatting in CI (Priority: P3)

ESLint runs beside Prettier in CI; a pull request that breaks either fails.

### Edge Cases

- **A crash between a chain transaction and its event**: the next pass observes the state and records it; nothing
  is lost.
- **A chain reorganization**: only finalized state is recorded (finalized block on Base and Arbitrum, confirmed
  state on Tron); the worker's own sends still act on the latest block.
- **Intermediate chain transactions are not recorded**: states are observed, not each transaction. An accepted
  limitation (decision 011).
- **A partition count change**: never in place, because it would reorder claims; a new topic filled by replay.
- **The log keeps 30 days**: anything older is read from Postgres, which keeps everything.
- **An unroutable task**: returned to the publisher, not dropped.
- **The cluster's own database**: load runs never use production's database or posting accounts.
- **X post text**: never stored in any of the new stores (history, log, queue, cache), as nowhere else.
- **Several page replicas and the session-bound locks**: the bot and the workers keep the session pooler; only
  page replicas use the transaction pooler, which the export's cursor must respect (one transaction).

## Requirements

### History and delivery

- **FR-1201**: Every claim change (recorded, locked, judged, corrected) writes its event in the same transaction,
  carrying the facts as they were (outcome, who decided, the correction's reason code), never post text.
- **FR-1202**: Each event gets the next per-claim sequence number, allocated in its transaction under a lock on
  the claim, so sequence order is commit order.
- **FR-1203**: The settlement worker records chain events as observations of finalized state, unique by network,
  contract, stake and state, with the observed block and time; a stake first seen voided or paid also yields its
  settlement, dated from the chain.
- **FR-1204**: One publisher feeds both brokers, with a separate cursor and a delivery record per broker; one
  broker's outage never delays the other.
- **FR-1205**: The log counts an event delivered only when acknowledged by all its in-sync copies; the queue only
  on a publisher confirm, with unroutable messages returned.
- **FR-1206**: Every reader is idempotent by event id and never acts out of a claim's sequence: a gap is filled
  from the history first.
- **FR-1207**: Broker recovery replays a time range to one broker; view rebuild starts a new reader version with
  its own identity, ledger and tables. A rebuild never reuses an old ledger.
- **FR-1208**: The log topic is keyed by claim, has 6 partitions and keeps 30 days; a partition change is a new
  topic filled by replay.

### Work queue

- **FR-1209**: Repost tasks for listed authors' judged claims go through the task queue with the retry delays of
  User Story 5 and a dead-letter queue after five failures; the queue settings are declared, never defaults.
- **FR-1210**: A consumer acknowledges only after its effect is recorded in Postgres; anything that posts goes
  through the existing reservation and daily caps.
- **FR-1211**: With no broker configured, the bot, the feed and the settlement worker behave exactly as today.

### Pages, cache, live updates

- **FR-1212**: Claim and author pages are cached 30 seconds and dropped when the claim is judged or corrected;
  wager pages are never cached; fetched evidence pages (not X) are cached.
- **FR-1213**: Public pages are rate-limited per address.
- **FR-1214**: Page replicas reach Postgres through the transaction pooler with a setting proved by a test; the bot
  and the workers stay on the session pooler.
- **FR-1215**: The owner's status page pushes a fresh snapshot over a live connection behind its sign-in when an
  event arrives.
- **FR-1216**: The verdict history export streams from a database cursor inside one transaction and honours the
  client's pace.

### Running and scaling

- **FR-1217**: CI builds and pushes one Node image and one Python image per commit on main; ESLint and Prettier
  both run in CI.
- **FR-1218**: One chart describes the whole system, with a local values file and a production values file; the
  production file is written but not applied.
- **FR-1219**: Pages and the bot are separate workloads from one image, split by the existing jobs flag; pages scale
  1–4 on CPU; queue consumers 1–3 on queue depth; log consumers up to one per partition on lag.
- **FR-1220**: The bot and each market's settlement worker run as exactly one copy, never overlapping in a rollout;
  each settlement worker holds a session lock per network and contract for its whole life and sends nothing
  without it.
- **FR-1221**: Migrations run before a release starts and stay backward compatible, so a rollback never needs a
  down migration.
- **FR-1222**: Every service exposes request rate, p95, queue depth, consumer lag and dead letters to the metrics
  store; dashboards show them.
- **FR-1223**: Load runs run only in the local cluster against its own database, a local chain and stubbed X and
  model, and fill one results table that names machine, date and replica count.

### Key Entities

- **Event**: one fact, once: type, origin (database or chain), claim, per-claim sequence, the facts at the time,
  and for chain events the network, contract, stake, state and observed block.
- **Event delivery**: one per event per broker, with the time it was delivered.
- **Processed event**: one per event per reader version, so a reader acts once.
- **Repost task**: a queued instruction to repost a listed author's verdict, with its attempt count.
- **Statistics view**: author records and business metrics, one set of tables per reader version.
- **Load result**: one row per run: machine, date, scenario, replica count, throughput, p95, lag, scale-up time.

## Success Criteria

- **SC-1201**: In a crash test that kills the publisher, the settlement worker and each broker at random points
  across 1,000 claim and stake changes, every reader ends with each fact exactly once and in per-claim order.
- **SC-1202**: With one broker down for an hour, the other's delivery delay stays within its normal p95.
- **SC-1203**: The results table exists, with page throughput and p95 at 1, 2, 3 and 4 page replicas, consumer lag
  under a burst, each autoscaler's scale-up time, and the replica count at which the database becomes the limit.
- **SC-1204**: A repost failing five times is in the dead-letter queue exactly once; with three consumers, posts
  never exceed the daily cap.
- **SC-1205**: A correction is visible on its claim page on the first request after it is written, under load.
- **SC-1206**: The status page shows a new settlement within 5 seconds, without a reload.
- **SC-1207**: Exporting 100,000 verdicts to a slow client keeps server memory flat (within 10% of idle).
- **SC-1208**: A rebuilt statistics view matches the live one row for row.
- **SC-1209**: Production behaves exactly as before throughout: the existing suite passes, and the droplet's
  services and deploy are unchanged.

## Assumptions

- The owner's machine can run the local cluster with brokers, cache and dashboards; numbers are labelled with that
  machine.
- Postgres in the local cluster is a local instance; production stays on Supabase.
- The registry is GitHub's, under the repository.
- The production pooler's client and backend limits are unread (UNRECONCILED); they block production scaling, not
  this feature.

## Dependencies

- **Constitution amendment before code**: VII names Redis, RabbitMQ and WebSocket but not the event log or the
  cluster, and "Operational Constraints" still says exactly one instance runs. Decision 011 is accepted; the
  constitution must say so (a MINOR bump) before implementation starts.
- New dependencies (broker and cache clients, lint, load tool) each need the owner's approval with a reason.
- Decision 003's rules hold: correctness stays in Postgres, delivery is at least once, the X poll stays behind any
  push.

## Out of scope

Moving production (a larger server or a managed cluster, and its cost, is the owner's decision). A public live
page. Recording every chain transaction from contract logs. A paid database tier or read replica. The `verdict.reply`
queue (named "later" in decision 011).
