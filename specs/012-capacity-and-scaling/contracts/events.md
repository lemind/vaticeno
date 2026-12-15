# Contract: events, the log topic and the task queue

## Event envelope (the `events` row, and every message body)

```json
{
  "id": "uuid",
  "claimId": "uuid",
  "seq": 7,
  "type": "claim.judged",
  "schemaVersion": 1,
  "origin": "db",
  "occurredAt": "2026-12-07T10:00:00Z",
  "observedAt": "2026-12-07T10:00:00Z",
  "facts": { }
}
```

Messages carry this JSON, UTF-8, unchanged from the row. `occurredAt` is null for a chain state whose time the
chain does not keep (data-model derivation table). Within a `schemaVersion`, fields are only added, never renamed,
retyped or removed; a reader ignores fields it does not know. A new type is also additive: a type is `namespace.name`
(lowercase, `_` allowed), and a reader reads, ledgers and skips a type it does not use. A new value in a fact
(an outcome, a reason) is a breaking change for the readers that check it: a new version.

**Versions.** Writers stamp one version (`SCHEMA_VERSION`); each reader reads a set (`READ_VERSIONS`) and rejects
any other. A new version ships in two deploys: first every reader learns it (its set grows), then the writers stamp
it, so a running reader never meets a version it does not know. A reader keeps reading the older versions while
events of them are kept. A rejected event stays ledgered under that reader's name; a reader with new rules takes a
new name (`statistics:vN+1`, `page-cache:v2`, `repost:v2`) to read it again, statistics through `stats.rebuild`.
The shared cases every reader, Node and Python, must read or reject alike, with the outcomes both count and facts
both refuse, are `fixtures/events/envelopes.json`. A reader rejects an envelope that fails its Zod (Node) or
pydantic-free dataclass check (Python), never by guessing: it logs `events.envelope_rejected` with the event id,
records the event in its ledger with outcome `rejected` (so the claim's later events are not held behind a gap),
and counts it on `vaticeno_events_rejected_total{reader}`. The event stays in Postgres; a fixed reader version can be
rebuilt over it.

## `facts` per type

| Type | Facts |
|---|---|
| `claim.recorded` | `slug`, `authorXUserId`, `deadlineAt` (null when none), `sourceKind` (the claim's resolution method, `price_feed`/`model`; null when none) |
| `claim.locked` | `slug`, `lockedAt` |
| `claim.judged` | `slug`, `authorXUserId`, `outcome` (`hit`/`miss`/`void`), `decidedBy`, `voidReason?` |
| `claim.corrected` | `slug`, `authorXUserId`, `from`, `to`, `decidedBy`, `reasonCode` (1/2/3; null only on a backfilled correction older than 0032) |
| `stake.*` | `network`, `contract`, `stakeId` (decimal text), `state` (the stake's state as read at `observedBlock`, the same on every event derived from that read), `outcome?` (`hit`/`miss`/`void`, absent while none), `settledAt?`, `observedBlock`, `derived` (true when inferred from a later state) |

Ids and enums only: no post text, no reason prose, no handles (a handle is a display cache, INIT_SPEC §3). Any
type may carry `backfilled: true`: written by `events:backfill` for a claim older than the log (data-model).

## Log topic `claim-events`

- Key: `claimId`. Value: the envelope. Header `event-id`.
- 6 partitions, fixed. Retention 30 days (`retention.ms` 2592000000). Local: replication factor 1. Production values:
  3, `min.insync.replicas` 2.
- Producer: idempotent, `acks=all`. Delivered = the delivery report succeeded → `event_deliveries (id, 'kafka',
  'delivered')`. The publisher is a singleton (Recreate, plus a session advisory lock per broker), so one claim's
  events reach the topic in sequence order.
- Consumer groups: `status-live-<random>`, one per process (starts at latest, commits nothing, no ledger: it only wakes the page; a shared group would split the partitions between processes), `statistics:v<N>`
  and `page-cache:v<N>` (a new group starts at the earliest offset, `auto.offset.reset=earliest`). A partition
  change is a new topic `claim-events.v2` filled by replay.

## Task queue

| Name | Kind | Declared settings |
|---|---|---|
| `vaticeno.tasks` | direct exchange, durable | — |
| `vaticeno.retry` | direct exchange, durable | — |
| `feed.post` | quorum queue, `vaticeno.tasks` key `feed.post` | `x-delivery-limit: 3`, `x-dead-letter-exchange: vaticeno.retry`, `x-dead-letter-routing-key: delay.1`, `x-dead-letter-strategy: at-least-once`, `x-overflow: reject-publish` |
| `feed.post.delay.1`…`.4` | quorum queues, `vaticeno.retry` keys `delay.1`…`delay.4` | `x-message-ttl` 30 s, 2 min, 10 min, 30 min; `x-dead-letter-exchange: vaticeno.tasks`, `x-dead-letter-routing-key: feed.post`, `x-dead-letter-strategy: at-least-once`, `x-overflow: reject-publish` |
| `feed.post.dead` | quorum queue, `vaticeno.tasks` key `feed.post.dead` | `x-delivery-limit: -1` (unlimited, replacing RabbitMQ 4's default of 20: it is read by hand, and a message read and requeued is never dropped) |

- Published by the publisher only for a live (not `backfilled`) `claim.judged` event whose author is on the owner's list
  (`FEED_SHOW_AUTHOR_IDS`, decision 011), with `message-id` = the event id (the task's stable id). Every other
  event, an unlisted author's verdict included, gets `event_deliveries (id, 'rabbitmq', 'not_applicable')`: the
  queue carries tasks, not the history. The task reposts its own claim: the consumer runs the verdict-repost step
  (`src/content/verdict-run.ts`) for that claim alone, under every condition of the daily run, re-checked when the
  task is consumed: the author still listed, a reply id, inside the 7-day window, no correction, no STOP, not
  reposted before, then the spend cap, the one-a-day reservation and dry run (spec 005 FR-014b, T1256i). It never
  reposts another claim; the daily timer alone takes the newest.
- **What each result does**:
  - posted, logged (dry run), cap reached, spend cap: final, recorded and acked.
  - the claim fails a condition (author not listed, older than 7 days, corrected, author opted out, already
    reposted): final `skipped: <the first condition failed>`.
  - a reply withheld by STOP (`verdict_withheld`): final `skipped`.
  - the verdict reply not posted yet (`verdict_reply_at` not set, not withheld), or marked with no post id (being
    sent right now, or an uncertain send, INIT_SPEC §6.7): **waiting**, retried through the delays; still so after
    the last one → final `skipped: reply not posted` or `skipped: reply uncertain`, never a dead letter (the daily
    verdict run picks the claim up later).
  - the repost failed at X: one try, as the daily run: final `skipped: repost failed`. X may have seen the post
    (INIT_SPEC §6.7).
  - an error (the database fails, a crash): retried through the delays; after the fifth attempt, a dead letter.
  - a task it cannot read (not JSON, an envelope its reader rejects, a version it does not know, a body whose id
    is not the message's): a dead letter at once, `dead_at` set when the id is a uuid, logged `repost.task_rejected`;
    no ledger row, so a fixed consumer can still run it from the dead queue.
- Published persistent, `mandatory`, on a confirm channel. Delivered = confirmed → `event_deliveries (id,
  'rabbitmq', 'delivered')`. A returned (unroutable) message is an error: not marked delivered, the pass fails and the publisher backs off,
  logged; the rest of the batch is marked.
- **One delay queue per attempt** (research R12): a quorum queue expires messages from its head, so mixed delays in
  one queue would hold a 30-second retry behind a 30-minute one.
- **Order on receipt**: first the ledger: a task already finished (its `repost:v1` row exists) is acked at once,
  never counted and never dead-lettered, however often a crash made the broker redeliver it. Only then the count.
- **Attempt** = one delivery of a task not yet finished: `task_attempts.attempts` after the consumer raises it,
  in its own transaction, before any work. Never the broker's `x-death`: RabbitMQ 4 does not update it for a message a client republishes, so it
  would reset every cycle and a failing task would loop forever (RabbitMQ 4.0.1 release notes). The RabbitMQ
  image is pinned to a 4.x tag (research R4).
- **On receipt** of an unfinished task with attempt > 5 (earlier deliveries all crashed): dead-letter at once,
  without running the step.
- **On failure** at attempt n < 5: publish a copy (same body) to `vaticeno.retry` with key `delay.<n>`, confirmed,
  then ack. At attempt 5: set `task_attempts.dead_at` (only if null), publish to `feed.post.dead`, confirmed, then
  ack. A crash between the steps can leave a second physical copy in a queue; the ledger and the one
  `task_attempts` row per task id absorb it. "Exactly once" means one logical record, never one physical message.
- A message the consumer never acks (a crash) is redelivered by the broker; after 3 deliveries (`x-delivery-limit`)
  it dead-letters to `delay.1` through the queue's own settings, so it is retried, never lost. Each receipt raised
  the attempt count, so a task that always crashes the consumer still reaches the dead queue.

## Readers that act outside Postgres

The page-cache invalidator's effect is a cache deletion, which no Postgres transaction covers. It deletes first,
then records the event in its ledger; a crash in between repeats a deletion, which is harmless.
- Ack only after the effect is in Postgres (`feed_posts` row, or a recorded "skipped: cap reached / not eligible").
