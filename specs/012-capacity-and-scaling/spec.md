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

Production does not move: no new server, no cluster, no broker or cache there, until the owner chooses a larger
server or a managed cluster (decision 011, "Where it runs"). Everything that needs a broker, a cache or the
cluster runs in the local cluster only. What reaches production is what is safe without them, deployed by the
same script to the same services: additive migrations (the event history, the bot's memory), code that behaves
as before when no broker, cache or metrics port is configured, and one documented step, importing the bot's
memory files into the database.

## User Scenarios & Testing

### User Story 1 — Every fact is recorded once and reaches every reader, whatever crashes (Priority: P1)

Every change that matters is written once to a permanent history, in order per claim. Claim changes (recorded,
locked, judged, corrected) are recorded in the transaction that makes them. Stake changes are **observed** on the
chain: every state the worker sees, and the states that must have come before it, until the stake reaches an end
state. The whole history goes to the event log; the events that create work go to the task queue. A crash, a
broker outage, or someone else calling the contract loses nothing that can be observed.

**Why this priority**: every other piece reads from it. Without one source of facts, the brokers would each
carry a different story.

**Independent Test**: in the local cluster, take a claim through its life and a stake through settlement. Kill
the publisher, the settlement worker and each broker in turn mid-run. Afterwards the history holds each observable
and derived fact once, in per-claim order; the log has every event; the queue has every task.

**Acceptance Scenarios**:
1. **Given** a claim change in the database, **When** its transaction commits, **Then** its event is in the history
   with the next per-claim sequence number, written in the same transaction; a rolled-back change leaves no event.
2. **Given** a stake whose on-chain state changed, **When** the settlement worker next reads the finalized chain,
   **Then** it records the new state once, with the block it observed; read again, neither the events nor the
   claim's sequence change.
3. **Given** someone other than the worker called a payout, even months after the hold, **Then** it is recorded
   exactly as the worker's own: a stake is watched until it reaches an end state (paid, voided, refunded, expired).
4. **Given** a stake first seen in a later state, **Then** the states that must have come before it are recorded
   too (the derivation table in the data model): a settlement is dated by the chain's settlement time, and a state
   whose time the chain does not keep (a match, a payout seen late) is recorded as observed, with no time claimed.
5. **Given** a VOID settled on chain (the contract refunds at once), **Then** both its settlement and its refund
   are recorded.
6. **Given** the event log is down for an hour, **Then** the task queue still receives every task on time, and the
   log catches up when it returns, in order. The reverse holds too.
7. **Given** an event delivered twice, **Then** every reader acts on it once.
8. **Given** a reader that sees a gap in a claim's sequence, **Then** it fills the gap from the history before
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
2. **Given** no valid sign-in, or a page from another site, **Then** the live connection is refused; a connection
   whose sign-in ends is closed.
3. **Given** the live connection drops, **Then** the page shows it is stale and reconnects; the page still works
   from a plain reload.

---

### User Story 5 — Reposts of listed authors' verdicts go through a work queue with retries (Priority: P2)

When a claim by an author on the owner's list is judged, a repost task is queued. A failing task is retried with
growing delays; after its fifth failed delivery it lands in a dead-letter queue, once, where the status page
counts it. A task already done is never counted again, however often it is redelivered.
More consumers never mean more posts: the daily caps and the posting reservation still decide.

**Independent Test**: in the local cluster, make the repost fail five times; it appears in the dead-letter queue
exactly once and is never posted twice.

**Acceptance Scenarios**:
1. **Given** a judged claim by a listed author, **Then** one repost task is queued; by any other author, none.
2. **Given** a task that fails, **Then** it is retried after 30 seconds, then 2, 10 and 30 minutes; after the fifth
   failure it has exactly one dead-letter record, whatever the number of copies the broker holds.
3. **Given** a judged claim whose verdict reply was deliberately withheld (the author sent STOP), **Then** the task
   ends at once as skipped; it is never retried or dead-lettered.
3a. **Given** a judged claim whose verdict reply is not posted yet, **Then** the task waits through the delays;
   still unposted after the last, it ends as skipped, never as a dead letter.
4. **Given** three consumers and ten due tasks, **Then** no more posts are made than the daily cap allows.
4a. **Given** tasks for two claims, **Then** each reposts its own claim's verdict reply or is skipped with the
   reason (the daily cap, the author no longer listed, older than 7 days, corrected, STOP), never another claim's.
5. **Given** a consumer that crashes after posting but before acknowledging, **Then** the repeat delivery finds the
   post already recorded and does not post again.
6. **Given** production with no broker configured, **Then** reposts run exactly as they do today.

---

### User Story 6 — Public pages stay fast and correct under load (Priority: P2)

Claim and author pages are served from a short-lived cache. A claim page is never served stale after a change to
the claim itself (an amendment, its lock, expiry, verdict or correction): its cache entry belongs to one version
of the claim. What sits beside the claim (who joined, evidence, handles) and an author page may lag by up to 30
seconds. Public pages are rate-limited per address; page replicas share database connections through the
transaction pooler.

**Independent Test**: under load in the local cluster, correct a verdict; the claim page shows the correction on
the next request, and the database's connection count stays inside its limit at 4 page replicas.

**Acceptance Scenarios**:
1. **Given** a claim page served recently and the claim unchanged, **Then** a repeat within 30 seconds is served
   from the cache.
2. **Given** a claim amended, locked, expired, judged or corrected, **Then** the next request for its page renders
   the new version,
   even if the event log or the invalidator is down.
3. **Given** a claim judged or corrected, **Then** its author's page shows it within 30 seconds.
4. **Given** a wager page, **Then** it is never cached.
5. **Given** one address over the rate limit, **Then** it gets a "too many requests" answer, and other addresses are
   unaffected; an address in a forwarding header is believed only from the proxies the deployment names.
6. **Given** the cache is down, **Then** pages are served from the database, slower but correct.
7. **Given** fetched evidence pages (never X), **Then** a repeat fetch inside the cache's lifetime is served from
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

A linter runs beside Prettier in CI; a pull request that breaks either fails.

### Edge Cases

- **A crash between a chain transaction and its event**: the next pass observes the state and records it; nothing
  is lost.
- **A chain reorganization**: only finalized state is recorded (finalized block on Base and Arbitrum, confirmed
  state on Tron); the worker's own sends still act on the latest block.
- **What the chain cannot tell**: states are observed, not transactions. A state that came and went between two
  passes is derived, not seen, and the chain keeps no time for a match or a payout. Recording those exactly needs
  the contract's logs; not built, an accepted limitation (decision 011).
- **Two publishers during a rollout**: never; the publisher is a singleton like the bot, so the log's raw order per
  claim is the sequence order.
- **An event written years ago**: every event carries its schema version; payload changes are additive within a
  version, so a rebuild always understands old events.
- **A partition count change**: never in place, because it would reorder claims; a new topic filled by replay.
- **The log keeps 30 days**: anything older is read from Postgres, which keeps everything.
- **An unroutable task**: returned to the publisher, not dropped.
- **The cluster's own database**: load runs never use production's database or posting accounts.
- **X post text**: never stored in any of the new stores (history, log, queue, cache), as nowhere else.
- **The bot restarts on a fresh disk**: its memory is in Postgres, so nothing is answered twice and no STOP is
  forgotten.
- **Claims older than the history**: given their events once by a backfill; statistics never miss them.
- **Several page replicas and the session-bound locks**: the bot and the workers keep the session pooler; only
  page replicas use the transaction pooler, which the export's cursor must respect (one transaction).

## Requirements

### History and delivery

- **FR-1201**: Every claim change (recorded, locked, judged, corrected) writes its event in the same transaction,
  carrying the facts as they were (outcome, who decided, the correction's reason code), never post text. Every event
  carries a schema version; within a version, payload changes are only additive.
- **FR-1202**: Each event gets the next per-claim sequence number, allocated in its transaction under a lock on
  the claim, so sequence order is commit order.
- **FR-1203**: The settlement worker records chain events as observations of finalized state, unique by network,
  contract, stake and state, with the observed block and time. It watches every stake it knows until an end state
  is recorded, however long that takes. A stake first seen in a later state also yields the states that must have
  preceded it (data-model derivation table), including both settlement and refund for a VOID settled on chain. An
  event's time is the chain's where the chain keeps one (`settledAt`), and otherwise left unknown beside its
  observation time. A repeated observation changes nothing, not even the claim's sequence. Each pass reads a
  bounded batch, least recently read first, so the work per pass stays fixed and every stake is read again in
  turn. A node that cannot
  serve the finalized state delays the events; they are never written from state that is not final.
- **FR-1204**: One publisher, a singleton, feeds both brokers with an independent loop and a delivery record per
  broker; one broker's outage never delays the other. The log receives every event. The queue receives only events
  that create a task; every other event is recorded as not applicable to the queue, never as delivered.
- **FR-1205**: The log counts an event delivered only when acknowledged by all its in-sync copies; the queue only
  on a publisher confirm, with unroutable messages returned.
- **FR-1206**: Every reader is idempotent by event id and never acts out of a claim's sequence: a gap is filled
  from the history first.
- **FR-1207**: Broker recovery replays a time range to one broker; view rebuild starts a new reader version with
  its own identity, ledger and tables. A rebuild never reuses an old ledger. A new reader starts from the oldest
  event in the log, and claims older than the log get their events once, by a backfill, so a view counts every
  claim.
- **FR-1208**: The log topic is keyed by claim, has 6 partitions and keeps 30 days; a partition change is a new
  topic filled by replay.

### Work queue

- **FR-1209**: Repost tasks go through the task queue with the retry delays of User Story 5 and a dead-letter
  queue after five failed deliveries (a delivery of a task already done is acknowledged, never counted); every queue setting is declared, the delivery limit included, never left to defaults.
  Each task has a stable id; a dead letter is one record per task id, whatever the copies. Attempts are counted in
  Postgres, every delivery counting, never from the broker's headers.
- **FR-1209a**: Tasks are queued only for authors on the owner's list. A verdict reply deliberately withheld
  (STOP), or sent with an uncertain result, ends the task as skipped. A reply not yet posted makes the task wait
  through the delays; still unposted after the last, it ends as skipped. Only errors make dead letters.
- **FR-1210**: A consumer acknowledges only after its effect is recorded in Postgres; anything that posts goes
  through the existing reservation and daily caps.
- **FR-1211**: With no broker configured, the bot, the feed and the settlement worker behave exactly as today.

### Pages, cache, live updates

- **FR-1212**: Claim pages are cached 30 seconds under a key that changes with every write to the claim itself,
  so a claim page is never stale after an amendment, lock, expiry, verdict or correction, whether or not the log
  and the invalidator are up; what other records add (who joined, evidence, handles) shows within 30 seconds. Author pages are cached 30
  seconds and also dropped by the invalidator. Wager pages are never cached; fetched evidence pages (not X) are
  cached.
- **FR-1213**: Public pages are rate-limited per address, reading forwarded addresses only from the named proxies.
  With no cache configured or the cache down, the limit is counted in each process's memory and still applies,
  per process: with several page replicas an address may get up to that many times the limit until the cache is
  back, an accepted degraded mode.
- **FR-1214**: Page replicas reach Postgres through the transaction pooler with a setting proved by a test; the bot
  and the workers stay on the session pooler.
- **FR-1215**: The owner's status page shows a fresh snapshot, told over a live connection behind its sign-in, when an
  event arrives.
- **FR-1216**: The verdict history export streams from a database cursor inside one transaction and honours the
  client's pace; a client that disconnects ends the transaction at once, a client that takes nothing for 30 seconds
  is cut off, and an export runs at most 10 minutes.
  Exports run one at a time per process by default, on a connection of their own, so an export never holds a
  connection that pages or jobs need.

### Running and scaling

- **FR-1217**: CI builds and pushes one Node image and one Python image per commit on main; a linter and Prettier
  both run in CI.
- **FR-1218**: The repository's charts describe the whole system, each with a local values file and a production
  values file (written, not applied), installed in an order that works on an empty cluster: the operators, then
  the infrastructure (brokers, cache, and locally the database), then the application, whose migrations run
  before it starts.
- **FR-1219**: Pages and the bot are separate workloads from one image, split by the existing jobs flag; pages scale
  1–4 on CPU; queue consumers 1–3 on queue depth; log consumers up to one per partition on lag.
- **FR-1220**: The bot, the publisher and each market's settlement worker run as exactly one copy, never
  overlapping in a rollout. Each settlement worker holds a session lock per network for its whole life
  and sends nothing without it; the publisher holds one per broker and publishes nothing without it.
- **FR-1221**: Migrations run before a release starts and stay backward compatible, so a rollback never needs a
  down migration. The bot's memory moves into the database but keeps the old files current on every write until
  the owner closes the rollback window, so a rolled-back bot never answers twice or forgets a STOP.
- **FR-1222**: Page services expose request rate and p95 per route; workers expose messages processed per second,
  processing p95 and their lag; the brokers expose queue depth and consumer lag; dead letters are counted from
  their records. Dashboards show them all. Metrics are served on a port of their own, never the public one and
  never past the status page's sign-in; with no metrics port set (production today), nothing is exposed.
- **FR-1223**: Load runs run only in the local cluster against its own database, a local chain and stubbed X and
  model, and fill one results table that names machine, date and replica count. Images never contain secrets or
  state: environment files and the state directory are excluded from every build, and cluster workloads get stub
  credentials only.

### The bot's memory

- **FR-1224**: The bot's memory (the mention cursor, the mentions answered, failing or waiting for a quote, who
  said STOP and where, and the X login) lives in Postgres, not in files, so a restart, a second machine or a
  command run as any user sees the same memory. Behaviour is unchanged; the existing files are imported once.
- **FR-1225**: The X login is stored encrypted with a key kept only in the environment; the database alone never
  yields a usable token. One refresh happens at a time across every process, and every process then uses the
  new token.

### Key Entities

- **Event**: one fact, once: type, origin (database or chain), claim, per-claim sequence, the facts at the time,
  and for chain events the network, contract, stake, state and observed block.
- **Event delivery**: one per event per broker: delivered (with its time) or not applicable.
- **Task attempts**: one per task id: its attempt count, its last error and, for a dead letter, when it was
  dead-lettered. The status page counts the dead letters.
- **Bot memory**: the mention cursor, one record per mention the bot handled, who said STOP and where, and the
  encrypted X login.
- **Processed event**: one per event per reader version, so a reader acts once.
- **Repost task**: a queued instruction to repost a listed author's verdict, with its attempt count.
- **Statistics view**: author records and business metrics, one set of tables per reader version.
- **Load result**: one row per run: machine, date, scenario, replica count, throughput, p95, lag, scale-up time.

## Success Criteria

- **SC-1201**: In a crash test that kills the publisher, the settlement worker and each broker at random points
  across 1,000 claim and stake changes, every reader ends with each observable and derived fact applied once and in
  per-claim order (delivered at least once; the reader's ledger makes a repeat a no-op). A promise about every chain transaction is not made (FR-1203).
- **SC-1202**: With one broker down for an hour, the other's delivery delay stays within its normal p95.
- **SC-1203**: The results table exists, with page throughput and p95 at 1, 2, 3 and 4 page replicas, queue lag and
  consumer lag under a burst, each autoscaler's scale-up time, the peak memory of each broker, the cache and the
  metrics store, and the replica count at which the database becomes the limit, with the local database held to
  production's connection limit and measured again with a larger pool per process.
- **SC-1204**: A repost whose five deliveries all fail has exactly one dead-letter record, including when the consumer is killed
  between dead-lettering and acknowledging; with three consumers, posts never exceed the daily cap.
- **SC-1205**: A correction is visible on its claim page on the first request after it commits, under load and
  with the event log stopped; on its author's page within 30 seconds.
- **SC-1206**: The status page shows a new event within 5 seconds of its reaching the log, without a reload. (A
  settlement's event waits for the chain to finalize and the worker's next pass, minutes on Base and Arbitrum.)
- **SC-1207**: Exporting 100,000 verdicts to a slow client keeps server memory flat (within 10% of idle).
- **SC-1208**: A rebuilt statistics view matches the live one row for row.
- **SC-1209**: Production behaves for its users exactly as before throughout: the existing suite passes; the
  droplet keeps its server, its services and its deploy script, which gains only additive migrations, the
  one-time import of the bot's memory.
- **SC-1210**: A bot restarted on an empty disk answers no mention twice and keeps every STOP; two processes
  refreshing the X login at once leave one working login that both use.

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
  constitution must say so (a MINOR bump) before implementation starts. The same amendment clarifies V: a cache of
  other sites' pages, at most 10 minutes, in memory only and never X, is not storage (owner, 2026-12-07).
- New dependencies (broker and cache clients, lint, load tool) each need the owner's approval with a reason.
- Decision 003's rules hold: correctness stays in Postgres, delivery is at least once, the X poll stays behind any
  push.

## Out of scope

Moving production (a larger server or a managed cluster, and its cost, is the owner's decision). A public live
page. Recording every chain transaction from contract logs. A paid database tier or read replica. The `verdict.reply`
queue (named "later" in decision 011).
