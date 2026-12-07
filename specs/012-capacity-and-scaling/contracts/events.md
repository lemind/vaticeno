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
retyped or removed; a reader ignores fields it does not know. A breaking change is a new version, and readers
keep understanding every older one. A reader rejects an envelope that fails its Zod (Node) or
pydantic-free dataclass check (Python) by logging it and moving it to its own dead letter, never by guessing.

## `facts` per type

| Type | Facts |
|---|---|
| `claim.recorded` | `slug`, `authorXUserId`, `deadlineAt`, `sourceKind` |
| `claim.locked` | `slug`, `lockedAt` |
| `claim.judged` | `slug`, `authorXUserId`, `outcome` (`hit`/`miss`/`void`), `decidedBy`, `voidReason?` |
| `claim.corrected` | `slug`, `authorXUserId`, `from`, `to`, `decidedBy`, `reasonCode` (1/2/3) |
| `stake.*` | `network`, `contract`, `stakeId`, `state`, `outcome?`, `settledAt?`, `observedBlock`, `derived` (true when inferred from a later state) |

Ids and enums only: no post text, no reason prose, no handles (a handle is a display cache, INIT_SPEC §3).

## Log topic `claim-events`

- Key: `claimId`. Value: the envelope. Header `event-id`.
- 6 partitions, fixed. Retention 30 days (`retention.ms` 2592000000). Local: replication factor 1. Production values:
  3, `min.insync.replicas` 2.
- Producer: idempotent, `acks=all`. Delivered = the delivery report succeeded → `event_deliveries (id, 'kafka',
  'delivered')`. The publisher is a singleton (Recreate, plus a session advisory lock per broker), so one claim's
  events reach the topic in sequence order.
- Consumer groups: `status-live` (starts at latest, no ledger: it only triggers a snapshot), `statistics:v<N>`,
  `page-cache:v<N>`. A partition change is a new topic `claim-events.v2` filled by replay.

## Task queue

| Name | Kind | Declared settings |
|---|---|---|
| `vaticeno.tasks` | direct exchange, durable | — |
| `vaticeno.retry` | direct exchange, durable | — |
| `feed.post` | quorum queue, `vaticeno.tasks` key `feed.post` | `x-delivery-limit: 3`, `x-dead-letter-exchange: vaticeno.retry`, `x-dead-letter-routing-key: delay.1`, `x-dead-letter-strategy: at-least-once`, `x-overflow: reject-publish` |
| `feed.post.delay.1`…`.4` | quorum queues, `vaticeno.retry` keys `delay.1`…`delay.4` | `x-message-ttl` 30 s, 2 min, 10 min, 30 min; `x-dead-letter-exchange: vaticeno.tasks`, `x-dead-letter-routing-key: feed.post`, `x-dead-letter-strategy: at-least-once`, `x-overflow: reject-publish` |
| `feed.post.dead` | quorum queue, `vaticeno.tasks` key `feed.post.dead` | `x-delivery-limit: 3` (it is read by hand; nothing dead-letters out of it) |

- Published by the publisher for every `claim.judged` event, with `message-id` = the event id (the task's stable
  id). Every other event gets `event_deliveries (id, 'rabbitmq', 'not_applicable')`: the queue carries tasks, not
  the history. The task is a trigger: the consumer runs the
  existing verdict-repost step (`src/content/verdict-run.ts`), which keeps its own selection (listed authors, never
  a corrected verdict, newest first, one a day, spec 005 FR-014b), its reservation and its caps.
- **Retryable** only when the verdict reply is still expected: the claim is judged, `verdict_withheld` is not set,
  and the reply is not on X yet (the bot posts it in a later step). The retries (30 s, 2, 10, 30 minutes) cover that
  wait. A reply withheld by STOP, and any other result (posted, cap reached, nothing new, not listed, corrected),
  is the task's final effect: recorded and acked, never retried.
- Published persistent, `mandatory`, on a confirm channel. Delivered = confirmed → `event_deliveries (id,
  'rabbitmq')`. A returned (unroutable) message is an error: not marked delivered, retried next pass, logged.
- **One delay queue per attempt** (research R12): a quorum queue expires messages from its head, so mixed delays in
  one queue would hold a 30-second retry behind a 30-minute one.
- **Attempt** = the sum of the `x-death` counts with reason `expired` across the four delay queues, plus one; it
  grows by one per full main → delay → main cycle, never with redeliveries.
- **On failure** at attempt n < 5: publish a copy (same body, same headers) to `vaticeno.retry` with key
  `delay.<n>`, confirmed, then ack. At attempt 5: insert the `dead_letters` row (one per task id), publish to
  `feed.post.dead`, confirmed, then ack. A crash between the steps can leave a second physical copy in a queue;
  the ledger and the one `dead_letters` row per task id absorb it. "Exactly once" means one logical record, never
  one physical message.
- A message the consumer never acks (a crash) is redelivered by the broker; after 3 deliveries (`x-delivery-limit`)
  it dead-letters to `delay.1` through the queue's own settings, so it is retried, never lost.

## Readers that act outside Postgres

The page-cache invalidator's effect is a cache deletion, which no Postgres transaction covers. It deletes first,
then records the event in its ledger; a crash in between repeats a deletion, which is harmless.
- Ack only after the effect is in Postgres (`feed_posts` row, or a recorded "skipped: cap reached / not eligible").
