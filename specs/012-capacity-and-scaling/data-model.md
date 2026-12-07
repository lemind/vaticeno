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
| `facts` | `jsonb not null` | the facts at the time, per type (contracts/events.md); never post text |
| `occurred_at` | `timestamptz not null` | the change's time; for a derived `stake.settled`, the chain's `settledAt` |
| `recorded_at` | `timestamptz not null default now()` | |
| `network` | `text` | chain events only (CHECK: not null iff `origin = 'chain'`) |
| `contract` | `text` | chain events only, lower-case address |
| `stake_id` | `numeric(78,0)` | chain events only |
| `observed_block_number` | `bigint` | chain events only |
| `observed_block_hash` | `text` | chain events only |

- `unique (network, contract, stake_id, type) where origin = 'chain'`: a state observed twice is written once
  (`ON CONFLICT DO NOTHING`).
- Index `(claim_id, seq)` from the unique constraint serves gap filling (R8).
- Grants: `INSERT, SELECT` to `settle_rw` (chain events, and the claim row's `event_seq` update), `SELECT` to
  `status_ro` and to the statistics role.

## `event_deliveries` (new): one row per event per broker

| Column | Type | Rule |
|---|---|---|
| `event_id` | `uuid not null references events(id)` | |
| `broker` | `text not null` | CHECK in `kafka`, `rabbitmq` |
| `delivered_at` | `timestamptz not null default now()` | |

- Primary key `(event_id, broker)`. Replay deletes rows in a range (contracts/cli.md); the publisher re-sends.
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
