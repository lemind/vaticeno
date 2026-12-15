# Data model: The full backend, measured under load

Two migrations, expand-only (research R10), each with a `-- Down:` block for the record: `drizzle/0033_events.sql`
(events, deliveries, readers, tasks, statistics) and `drizzle/0034_bot_state.sql` (the bot's memory).
Every enum column carries a CHECK (constitution VII). No column holds X post text (constitution V).

## `claims` (existing): two new columns

Every change the claim page shows writes the claim row in its own transaction, so the trigger moves
`row_version` with it: an amendment and a lock (`src/lifecycle/claims.ts`, `lock.ts`), an expiry (`expire.ts`), a
verdict and the verdict reply (the status and reply columns), a correction (its event raises `event_seq`).
T1224's test covers each path.

| Column | Type | Rule |
|---|---|---|
| `event_seq` | `integer not null default 0` | raised by one in each transaction that writes an event for the claim; the update takes the row lock that orders the claim's events |
| `row_version` | `bigint not null default 0` | raised by one (`new.row_version = old.row_version + 1`) by a `before update` trigger on `claims`, whoever writes the row (Node or Python); the claim page's cache key (contracts/http-and-cli.md). Monotonic, so two quick writes never share a key, as two equal timestamps could. The trigger is in 0033 and named in `src/db/schema.ts`'s comment |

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
  The transaction is bounded so a stalled worker never holds up the TypeScript side (constitution VII as amended):
  no chain call inside it (the state is read before), `SET LOCAL lock_timeout = '2s'` and `statement_timeout =
  '5s'`; a timeout ends the step for this pass, and the next pass observes again.
- Index `(claim_id, seq)` from the unique constraint serves gap filling (R8).
- Grants, each with its RLS policy for that role and command (RLS is on for every table and a grant alone reads
  zero rows: drizzle/0019, 0020, 0032):

| Role | Grants and policies |
|---|---|
| `settle_rw` (existing) | `INSERT, SELECT` on `events`; `INSERT` on `event_pending`; column-level `UPDATE (event_seq)` on `claims` (it already has `SELECT`); never general update rights on claims |
| `status_ro` (existing) | `SELECT` on `events`, `task_attempts`, `stats_v1_author`, `stats_v1_daily` |
| `stats_rw` (new, login role, the statistics reader and rebuild) | `SELECT` on `events`, `claims`, `published_verdicts`; `SELECT, INSERT, UPDATE` on `processed_events` (its own reader names only, by policy) and `stats_v1_*` (and each later version's tables, by that version's migration) |
| Node processes | the owner connection they use today; no new role |

### Chain observation: which stakes, and what is derived

The worker watches every stake it knows (from `settlement_outbox` and the stakes it records as matched) until an
**end state** is recorded: `Paid`, `Voided`, `Refunded` or `Expired`. There is no time horizon: a payout anyone
sends months after the hold is still observed. A stake with an end state is never read again.

**Bounded and fair**: the watch list is a table, `stake_watch` (`network`, `contract`, `stake_id` primary key;
`claim_id`; `last_read_at timestamptz`, null until first read; `done_at timestamptz`, set at the end state). Each
pass reads at most `EVENTS_STAKES_PER_PASS` (default 200) unfinished stakes, never-read first, then the longest
unread, and stamps `last_read_at`. New stakes are found by reading each claim's `stakesOf` at the same finalized
block until that block is an hour past the claim's deadline (no stake can be opened after it); then
`settlement_outbox.stakes_listed_at` is set and the claim's list is never read again. So a stake that existed
before 0033 is found once too. Progress survives restarts, every stake is read again within
⌈unfinished ÷ 200⌉ passes, and none starves however long the list grows. `settle_rw` gets `SELECT, INSERT,
UPDATE` on it with its RLS policies.

| First seen as | Events written (in this order) | Times |
|---|---|---|
| `Matched` | matched | unknown |
| `Settled` | matched, settled | matched unknown; settled = `settledAt` |
| `Paid` | matched, settled, paid | settled = `settledAt`; others unknown |
| `Voided` | matched, settled, voided | settled = `settledAt`; others unknown |
| `Refunded`, outcome `void` (an on-chain VOID refunds in the same call) | matched, settled, refunded | settled and refunded = `settledAt` |
| `Refunded`, no outcome (the timeout refund) | matched, refunded | unknown |
| `Expired` (an offer never taken) | expired | unknown |

**Reading at the finalized block.** EVM: the finalized block's number is read once per pass, and every stake is
read with `block_identifier` = that number, so all reads describe one block. Base and Arbitrum finalize about
15–40 minutes behind the head, older than many non-archive nodes keep state for: whether the public endpoints
(`mainnet.base.org`, `arb1.arbitrum.io/rpc`) serve it was measured on 2026-12-08: they do (research R13). A node that cannot
("missing trie node", "historical state unavailable") ends the step for the pass with one log line
(`events.state_unavailable`); events are delayed, never written from an unfinalized block. Tron: the stake is read
through the solidity node (`walletsolidity/triggerconstantcontract`), and the solidified block is fetched after
the read, so the recorded block is never older than the state it describes.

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

- Primary key `(event_id, broker)`. Delivery metrics count only `delivered`.

## `event_pending` (new): what each broker has not been sent yet

| Column | Type | Rule |
|---|---|---|
| `event_id` | `uuid not null references events(id)` | |
| `broker` | `text not null` | CHECK in `kafka`, `rabbitmq` |
| `pos` | `bigint not null` | the event's `pos`, copied so the publisher reads in order from this table alone |

- Primary key `(broker, pos)`; unique `(event_id, broker)`. Whoever inserts an event inserts a pending row for each
  broker in `EVENT_BROKERS`, in the same transaction (`recordEvent`, the worker's chain events); none where it is
  unset (the droplet).
- The publisher reads `where broker = $1 order by pos limit 500`; on an ack it deletes the pending row and inserts
  the `event_deliveries` row in one transaction. On the droplet, which names no broker, no pending rows are
  written; a database moved to a cluster queues its history once with `events:replay --never-sent`.
- **Replay** (contracts/http-and-cli.md): for one broker, the `delivered` rows whose `delivered_at` is in
  `[from, to)` are deleted and their pending rows inserted, in one transaction; `not_applicable` rows are left
  alone (the queue gets no task it never had). The range is on `delivered_at` because it is the broker that lost
  data, and every event has one, chain events with an unknown time included.

## `processed_events` (new): one row per event per reader version

| Column | Type | Rule |
|---|---|---|
| `reader` | `text not null` | e.g. `statistics:v1`, `page-cache:v1`, `repost:v1` |
| `event_id` | `uuid not null` | |
| `claim_id` | `uuid not null` | |
| `seq` | `integer not null` | |
| `outcome` | `text not null default 'applied'` | CHECK in `applied`, `rejected` (an envelope the reader could not read, contracts/events.md) |
| `processed_at` | `timestamptz not null default now()` | |

- Primary key `(reader, event_id)`; index `(reader, claim_id, seq desc)` gives a reader's last applied sequence per
  claim. A reader writes its row in the same transaction as its effect.
- A history reader of a new group (`statistics:vN`, `page-cache:vN`) starts at the log's earliest offset, never the
  latest, so it skips nothing published before it first connected.
- A new reader version never reads another version's rows (spec FR-1207).

## `task_attempts` (new): one record per task, its attempts and its dead letter

| Column | Type | Rule |
|---|---|---|
| `task_id` | `uuid primary key` | the task's stable id: the event id that created it |
| `queue` | `text not null` | CHECK in `feed.post` |
| `attempts` | `smallint not null default 0` | raised by one, in its own transaction, each time a consumer receives the task unfinished (its ledger row absent) and before any work, so a crash counts too; a finished task's redelivery is acked without counting |
| `last_error` | `text` | an error tag, never post text; for a task that ended skipped, `skipped: <reason>` (withheld by STOP, reply uncertain, reply not posted, repost failed) |
| `dead_at` | `timestamptz` | set (only if null) when the task is dead-lettered; a dead letter is a row with `dead_at` set |

The attempt count lives here, not in the broker: RabbitMQ 4 no longer updates `x-death` on a message a client
republishes (4.0.1 release notes), so a header count would reset on every cycle. The consumer sets `dead_at` before
publishing to `feed.post.dead`, so a crash that leaves two physical copies in the queue still leaves one record.
The status page's dead-letter count is `count(*) where dead_at is not null`; Python never asks RabbitMQ.

## Statistics view, per version: `stats_v1_author`, `stats_v1_daily`

| Table | Columns | Built from |
|---|---|---|
| `stats_v1_author` | `author_x_user_id` (pk), `hits`, `misses`, `voids`, `corrected`, `updated_at` | `claim.judged`, `claim.corrected` (a correction moves one count to another) |
| `stats_v1_daily` | `day` (pk), `recorded`, `judged`, `corrected`, `stakes_matched`, `stakes_settled`, `stakes_paid`, `stakes_voided`, `stakes_refunded`, `stakes_expired` | every event type, on the day of `coalesce(occurred_at, observed_at)`: a chain state whose time the chain does not keep counts on the day it was observed |

Version 2 creates `stats_v2_*` beside them; readers switch by setting; `v1` is dropped in a later release (R10).

**History older than the log**: claims recorded before 0033 have no events. `npm run events:backfill`, run by
every deploy after the migration and before any new process starts (`deploy/deploy.sh`; the chart's migration
hook Job), writes for each such claim the events its rows already show (`claim.recorded`, then
`claim.locked`, `claim.judged` and each `claim.corrected`, in that order, at their original times) with
`facts.backfilled = true`. A claim with `event_seq > 0` is skipped, so a rerun changes nothing. It runs before the new code because a live
event written first would take the claim's first sequence numbers: the backfill would then skip the claim, or,
widened, put its verdict after a correction, and readers apply events in sequence order. Stakes need no
backfill: the worker observes every known stake. Without it, author records would miss every older verdict, and
a correction of one would take away a count that was never added.

## Repost tasks

A repost task is a queue message (contracts/events.md) and its `task_attempts` row. Its effect is the existing
`feed_posts` row, which is already unique per claim ("never twice" lives in the database, spec 002), and its cap
is the existing daily reservation.

## The bot's memory (`drizzle/0034_bot_state.sql`): the `.state/` files become tables

Today the bot keeps its memory in two files on the droplet's disk (`.state/ingest.json`, `.state/x-oauth.json`);
INIT_SPEC §3 always meant them to be tables. A pod's disk is its own and is wiped on restart, so in the cluster a
file would forget answered mentions and every process would rotate its own copy of the X token. The tables keep
the files' fields one for one; the code reads and writes them where it reads and writes the files today, with
the same order of steps, so behaviour does not change.

| Table | Columns | Replaces |
|---|---|---|
| `ingest_state` | `id smallint primary key` (CHECK `id = 1`), `mentions_since_id text`, `last_successful_poll_at timestamptz`, `failing_tweet_id text`, `failing_attempts smallint`, `failing_next_at timestamptz` (CHECK: the failing fields are all set or all null, `next_at` may be null as in old files), `updated_at timestamptz` | the cursor fields and `failing` |
| `replied_mentions` | `tweet_id text primary key`, `pos bigint identity` (insertion order), `replied_at timestamptz default now()` | `replied_tweet_ids`; only ever added to, the last 1,000 read back as the file kept them |
| `reply_log` | `id bigint identity primary key`, `author_x_user_id text not null`, `at timestamptz not null` | `reply_log` (the sent replies of the last 24 hours, for the caps) |
| `mention_stops` | `author_x_user_id text primary key`, `conversation_id text not null`, `stopped_at timestamptz not null default now()` | `stopped_in` |
| `pending_quotes` | `tweet_id text primary key`, `pos bigint identity` (insertion order, read back in it), `author_x_user_id text not null`, `attempts smallint not null` (CHECK ≥ 0), `next_at timestamptz not null`, `quote_topic text` (the topic the bot derived; never post text), `conversation_id text` | `pending_quotes` |
| `x_token` | `id smallint primary key` (CHECK `id = 1`), `ciphertext bytea not null`, `iv bytea not null` (12 bytes), `auth_tag bytea not null` (16 bytes), `key_id smallint not null`, `expires_at timestamptz not null`, `updated_at timestamptz not null default now()` | `x-oauth.json` |

The first draft folded the replied ids, the reply log, the failing mention and the waiting quotes into one
`processed_mentions` table. The file does not hold what that needs (a replied id has no author, a reply-log entry
no post id, the failing mention no author), so neither the import nor `writeIngestState` with its old signature
could fill it. Each field therefore keeps a table of its own (decided while building T1211b, 2026-12-08).

- **The token is encrypted** with AES-256-GCM from `node:crypto` (no new dependency). The key is `X_TOKEN_KEY`
  (32 bytes, base64), in the environment only, never in the database or the images; `key_id` names which key
  sealed the row, so a key can be rotated. The database alone never yields a usable token. `expires_at` stays in
  clear, so knowing when to refresh needs no decryption.
- **One refresh at a time, for every process on every machine**: under the existing advisory refresh lock (ADR
  014), taken by default for every caller: read the row again, decrypt, ask X (30-second timeout), encrypt the new
  pair, write the row. No transaction is open while X is asked. A process that waited uses the token the other one
  got. X has spent the old refresh token by then, so the row write is tried three times; if it still fails, the
  mirror file keeps the new pair, an `x_token.save_failed` alert goes out and posting stops until
  `state:import -- --replace` (2026-12-09 review).
- **Import once**: `npm run state:import` reads each file into its own tables when they are empty and keeps a
  memory already there (`--replace` overwrites it, for going forward after a rollback); a missing file changes
  nothing, even with `--replace`. After it the new code reads the files only to compare them with the tables.
  Until the import, a bot that finds a file but no row refuses to start its poll ("run `npm run state:import`")
  rather than starting empty, which would answer every mention again; with no file either, it starts empty (a
  fresh install, a pod). A file newer than the tables (a later `last_successful_poll_at`, a later token expiry)
  means an older release ran after a rollback: the bot refuses the same way, naming `--replace`. Once the tables
  hold the memory, an unreadable file only alerts.
- **The mirror is a backup, never a gate**: it is written after the commit, and a failed write raises
  `state.mirror_failed` / `x_token.mirror_failed` and carries on, so a full disk never loses a reply.
- **Rollback stays safe: the files are kept current.** The tables are the source of truth, but while a rollback to
  a file-reading release is possible, every write of the memory also rewrites the two files, as today (atomic
  rename; the token file decrypted, mode 0600). A rollback therefore needs no step: the older bot finds files as
  current as the tables, answers nothing twice and keeps every STOP. A guard in the new release could not help,
  because a rollback runs the older release's code. The mirror is removed by a later release, once the owner
  closes the rollback window. Going forward again after a rollback: `npm run state:import -- --replace` (the
  files are then the newer copy). In the cluster the mirror writes to the pod's own disk and is only compared with the tables.
- **Grants**: none beyond the Node processes' owner connection; RLS on with no policies, so `status_ro`,
  `settle_rw` and `stats_rw` read nothing here.
- Ids, states and times only: no post text (constitution V).

## `published_verdicts` (existing view, ADR 013): two columns appended (`drizzle/0035_final_decision.sql`)

| Column | From | Meaning |
|---|---|---|
| `final_decided_by` | `coalesce(corrections.decided_by, resolutions.decided_by)` | who decided the published outcome |
| `final_decided_at` | `coalesce(corrections.created_at, resolutions.decided_at)` | when it was decided |

Read by the verdict history download and the settlement confirmation (a person's decision or correction is
already the second look), so neither works it out from `corrected_by` itself.

## Load results

Recorded as a table in `specs/003-python-platform/capacity.md` (the existing capacity document), one row per run:
machine, date, scenario, replica count, pool size per process, requests a second, p95, queue lag p95, consumer
lag p95, scale-up seconds, peak memory of Kafka, RabbitMQ, Redis and Prometheus. Not a database
table: the runs are few and hand-read from Grafana.
