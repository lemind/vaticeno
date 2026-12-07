# Data model: The full backend, measured under load

One migration, `drizzle/0033_events.sql`, expand-only (research R10), with a `-- Down:` block for the record.
Every enum column carries a CHECK (constitution VII). No column holds X post text (constitution V).

## `claims` (existing): one new column

| Column | Type | Rule |
|---|---|---|
| `event_seq` | `integer not null default 0` | raised by one in each transaction that writes an event for the claim; the update takes the row lock that orders the claim's events |

## `events` (new): every fact, once

| Column | Type | Rule |
|---|---|---|
| `id` | `uuid primary key default gen_random_uuid()` | the event id every reader de-duplicates by |
| `pos` | `bigint generated always as identity unique` | insertion order; the publisher reads oldest first (not a cursor: R2) |
| `claim_id` | `uuid not null references claims(id)` | |
| `seq` | `integer not null` | the claim's `event_seq` after the raise; `unique (claim_id, seq)` |
| `type` | `text not null` | CHECK in `claim.recorded`, `claim.locked`, `claim.judged`, `claim.corrected`, `stake.matched`, `stake.settled`, `stake.paid`, `stake.voided`, `stake.refunded`, `stake.expired` |
| `origin` | `text not null` | CHECK in `db`, `chain`; `claim.*` are `db`, `stake.*` are `chain` (CHECK) |
| `schema_version` | `smallint not null default 1` | the payload's version; additive changes only within a version |
| `facts` | `jsonb not null` | the facts at the time, per type (contracts/events.md); never post text |
| `occurred_at` | `timestamptz` | the change's time when known: commit time for `db` events, `settledAt` for a chain settlement (and for the refund of an on-chain VOID). Null when the chain keeps no time (a match, a payout, a void or a refund seen late) |
| `observed_at` | `timestamptz not null default now()` | when it was recorded; for a chain event with a null `occurred_at`, the change happened before the observed block |
| `network` | `text` | chain events only (CHECK: not null iff `origin = 'chain'`) |
| `contract` | `text` | chain events only, lower-case address |
| `stake_id` | `numeric(78,0)` | chain events only |
| `observed_block_number` | `bigint` | chain events only |
| `observed_block_hash` | `text` | chain events only |

- `unique (network, contract, stake_id, type) where origin = 'chain'`: a state observed twice is written once.
- **Writing a chain event without moving the sequence**: in one transaction the worker locks the claim row
  (`select … for update`), checks the unique key, and only if the event is absent raises `event_seq` and inserts.
  The lock makes the check safe; a repeated observation therefore changes neither the events nor the sequence.
- Index `(claim_id, seq)` from the unique constraint serves gap filling (R8).
- Grants: `INSERT, SELECT` on `events` to `settle_rw`; on `claims`, `settle_rw` gets column-level
  `UPDATE (event_seq)` only, with an RLS `UPDATE` policy for that role (it already has `SELECT`); never general
  update rights on claims. `SELECT` on `events` to `status_ro` and to the statistics role.

### Chain observation: which stakes, and what is derived

The worker watches every stake it knows (from `settlement_outbox` and the stakes it records as matched) until an
**end state** is recorded: `Paid`, `Voided`, `Refunded` or `Expired`. There is no time horizon: a payout anyone
sends months after the hold is still observed. A stake with an end state is never read again.

| First seen as | Events written (in this order) | Times |
|---|---|---|
| `Matched` | matched | unknown |
| `Settled` | matched, settled | matched unknown; settled = `settledAt` |
| `Paid` | matched, settled, paid | settled = `settledAt`; others unknown |
| `Voided` | matched, settled, voided | settled = `settledAt`; others unknown |
| `Refunded`, outcome `Void` (an on-chain VOID refunds in the same call) | matched, settled, refunded | settled and refunded = `settledAt` |
| `Refunded`, outcome `None` (the timeout refund) | matched, refunded | unknown |
| `Expired` (an offer never taken) | expired | unknown |

Already recorded states are skipped; only the missing ones are written. What this cannot give, by design: the time
of a match or a payout, and a state that came and went between two passes beyond what the end state implies.
Exact transactions need the contract's logs, not built (decision 011).

## `event_deliveries` (new): one row per event per broker

| Column | Type | Rule |
|---|---|---|
| `event_id` | `uuid not null references events(id)` | |
| `broker` | `text not null` | CHECK in `kafka`, `rabbitmq` |
| `status` | `text not null` | CHECK in `delivered`, `not_applicable` (the queue: an event that creates no task) |
| `delivered_at` | `timestamptz not null default now()` | |

- Primary key `(event_id, broker)`. Replay deletes `delivered` rows in a range (contracts/http-and-cli.md); the
  publisher re-sends. Delivery metrics count only `delivered`.
- The publisher's query is an anti-join of `events` with this table for one broker, ordered by `events.pos`.

## `processed_events` (new): one row per event per reader version

| Column | Type | Rule |
|---|---|---|
| `reader` | `text not null` | e.g. `statistics:v1`, `page-cache:v1`, `repost:v1` |
| `event_id` | `uuid not null` | |
| `claim_id` | `uuid not null` | |
| `seq` | `integer not null` | |
| `processed_at` | `timestamptz not null default now()` | |

- Primary key `(reader, event_id)`; index `(reader, claim_id, seq desc)` gives a reader's last applied sequence per
  claim. A reader writes its row in the same transaction as its effect.
- A new reader version never reads another version's rows (spec FR-1207).

## `dead_letters` (new): one logical record per task

| Column | Type | Rule |
|---|---|---|
| `task_id` | `uuid primary key` | the task's stable id: the event id that created it |
| `queue` | `text not null` | CHECK in `feed.post` |
| `attempts` | `smallint not null` | |
| `last_error` | `text not null` | an error tag, never post text |
| `dead_at` | `timestamptz not null default now()` | |

The consumer inserts it (`ON CONFLICT DO NOTHING`) before publishing to `feed.post.dead`, so a crash that leaves two
physical copies in the queue still leaves one record. The status page's dead-letter count reads this table; Python
never asks RabbitMQ.

## Statistics view, per version: `stats_v1_author`, `stats_v1_daily`

| Table | Columns | Built from |
|---|---|---|
| `stats_v1_author` | `author_x_user_id` (pk), `hits`, `misses`, `voids`, `corrected`, `updated_at` | `claim.judged`, `claim.corrected` (a correction moves one count to another) |
| `stats_v1_daily` | `day` (pk), `recorded`, `judged`, `corrected`, `stakes_matched`, `stakes_paid`, `stakes_voided`, `stakes_refunded` | every event type, by `occurred_at` day |

Version 2 creates `stats_v2_*` beside them; readers switch by setting; `v1` is dropped in a later release (R10).

## No new table for repost tasks

A repost task is a queue message (contracts/messages.md). Its effect is the existing `feed_posts` row, which is
already unique per claim ("never twice" lives in the database, spec 002), and its cap is the existing daily
reservation. The attempt count is the broker's own `x-death` count.

## Load results

Recorded as a table in `specs/003-python-platform/capacity.md` (the existing capacity document), one row per run:
machine, date, scenario, replica count, requests a second, p95, consumer lag p95, scale-up seconds. Not a database
table: the runs are few and hand-read from Grafana.
