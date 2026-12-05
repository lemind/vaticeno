# Plan: A corrected verdict is voided on chain

**Spec**: `specs/011-corrected-settlements/spec.md` · **ADR**: 015 · **Builds on**: spec 010 (ADR 013,
`published_verdicts`), `docs/settlement-policy.md`, `contracts/src/EscrowV2.sol` and `Escrow.sol` (unchanged) ·
**Revised** after the consistency review of 2026-12-05.

## Technical Context

Python 3.12 worker (`settle/`: web3 for EVM, tronpy for Tron), Node/TypeScript writers of corrections
(`src/resolve/recheck.ts`, `src/cli/verdict-recheck.ts`), Postgres 15+ (`security_invoker`). Tests: pytest against
anvil with forge-built v1 and v2, integration tests on real Postgres, one end-to-end run on Tron Nile through the
worker. **No new dependency, no contract change.**

## Constitution Check (pass, before and after design)

| Principle | Effect |
|---|---|
| II. Checkable by construction | strengthened: money follows the published verdict inside the hold; two more rules move into the database |
| III. Outage is not a verdict | a failed or unmined void is retried while the hold lasts, never recorded as done; a void-step error never stops other settlement work |
| V. IDs, not text | the chain carries a hash of the correction's id, never its reason text |
| VII. Boring | no new process or dependency: one worker step, two tables, one migration, one hourly check |
| Settlement policy | changes, by ADR 015: the referee voids a corrected verdict, not only the guardian |

## Architecture: before and after

Drawn on the architecture page, section 4: the timeline of a stake, and the worker before and after.

**Before**: corrections reach `published_verdicts` but never the chain; `finish_stakes` pays whatever is on chain
after the hold.

**After**:
- An hourly free recheck writes corrections for claims with a stake in its hold.
- A worker step, `void_corrected`, compares each voidable stake with the published verdict and voids it inside the
  hold.
- `stake_voids` records every void and its transactions; `stake_alerts` makes each alert reach the owner once.
- `finish_stakes` waits while a void is in flight, and otherwise pays by the contract's rules.

## Behaviour matrix (the worker tests' rows)

"Differs" compares the stake's on-chain outcome (Hit, Miss) with `published_verdicts.outcome`; a published VOID
differs from both. "Voidable" means `Settled` and chain time `< settledAt + settlementWindow`. Rows apply to every
claim inside the horizon (`deadline_at > now() − (timeout + window + 2 days)`), **whatever the outbox row's
state**.

| On-chain state | Condition | Worker does |
|---|---|---|
| `Matched` | published verdict differs from the outbox row, before `settle()` | spec 010: row refused (`failed`), refund at the timeout. Any stake already `Settled` under it is handled by the rows below |
| `Settled`, voidable, differs | correction has a code, no void row | record `stake_voids` (`sending`), send `voidStake(id, code, correction_ref)`, append the hash, wait; mined → `sent` + alert `void_sent` |
| `Settled`, voidable, differs | void row `sending`, some hash in flight | nothing (wait) |
| `Settled`, voidable, differs | void row `sending`, no hash in flight (dropped, or never saved) | send again, append the new hash |
| `Settled`, voidable, differs | no code | alert `correction_needs_code` (with the hold's end time) |
| `Settled`, voidable, differs | the contract refuses the void in simulation, stake still `Settled` | `last_error`, alert `void_failed` once with the hold's end (the guardian voids by hand) |
| `Settled`, hold ended, differs | any | void row (if any) → `late` + alert `void_late`: a pending void can only revert now. `payout()` by the contract's rules |
| `Refunded` / `Voided` / `Expired` | any | nothing (a `sending` row whose stake is now `Voided` → `sent`) |
| `Paid` | differs | alert `paid_superseded` once (a `sending` row → `late`); nothing sent |

## Design

### Database: `drizzle/0032_corrected_settlements.sql` (additive, with a `-- Down:` block)

- **`corrections.chain_reason`**: `smallint`, `CHECK (chain_reason BETWEEN 1 AND 3)`. The column is nullable for
  old rows.
- **Insert-only rules**: a `BEFORE INSERT` trigger `corrections_insert_rules` refuses a null `chain_reason`, and
  refuses `to_outcome = 'void'` unless `decided_by = 'human'`. It is a trigger, not a `NOT VALID` check, because
  Postgres checks a `NOT VALID` constraint on every UPDATE of an old row, and the bot updates `posted_at` and
  `posted_tweet_id` on corrections it posts.
- **Code frozen once set**: `chain_reason` cannot change once it is not null; a null may be filled once.
  Implemented by extending the `corrections_frozen` trigger.
- **The view**: `CREATE OR REPLACE VIEW "published_verdicts" WITH (security_invoker = true) AS` the 0031 body plus,
  at the end, `c."id" AS correction_id`, `c."chain_reason"`, and `c."decided_by" AS corrected_by`. `OR REPLACE` with
  appended columns keeps the grants; the explicit `WITH` keeps the option, since `OR REPLACE` resets options it is
  not given. The Down block drops the view, recreates 0031's view, and re-grants.
- **`stake_voids`**:
  - columns `id uuid default gen_random_uuid()`, `network`, `escrow` (address, lower case), `stake_id text`,
    `claim_id → claims`, `correction_id → corrections`, `chain_reason`, `state`, `tx_references text[]`,
    `attempts`, `last_error`, `created_at`, `finished_at`;
  - `state` is one of `sending`, `sent`, `late`;
  - `UNIQUE (network, escrow, stake_id)`.
- **`stake_alerts`**: `network`, `escrow`, `stake_id`, `kind`, `created_at`, with `PRIMARY KEY (network, escrow,
  stake_id, kind)`. `kind` is one of `void_sent`, `void_failed`, `void_late`, `correction_needs_code`,
  `paid_superseded`.
- **Row-level security and grants**: RLS is enabled on both new tables, following 0023's `network_health` pattern.
  `settle_rw` may SELECT, INSERT and UPDATE them, with policies; `status_ro` may SELECT.
- **Journal**: the entry's `when` is later than 0031's.

### Node

- **Writers** (`src/resolve/recheck.ts`):
  - `writeCorrection` takes `chainReason`; the weekly and hourly runs write 2. (A rule "newer run means the source
    changed" was dropped in review: the second read before settlement stores a newer run for every staked claim.)
  - `correctByHand` takes `chainReason` and accepts `outcome` hit, miss or void. A VOID names no deciding evidence
    (nothing establishes it), and is `decided_by = 'human'`; its reason text says why.
- **Hourly check** (`correctStakedInHold`, run in the `resolve` job after confirmation): it re-decides from stored
  evidence, with no paid read, the claims that have a `matched` outbox row and either no `sent_at` or `sent_at`
  within the last 72 hours plus one hour. It writes a correction where the rules now differ. The weekly run is
  unchanged for everything else.
- **CLI** (`src/cli/verdict-recheck.ts`): `--code 1|2|3` is required with `--correct` and checked at the top, before
  `--rejudge`'s paid read. `--outcome void` is allowed, without `--deciding-evidence`.
- **Second read** (`src/resolve/settlement.ts`): it uses the view's `corrected_by` when the claim was corrected
  (a person's correction is the second look), and `secondReadAgrees` compares with the published outcome, not the
  resolution's.
- **Claim page**: when a stake was voided, it says how many, with the correction's code and its on-chain reference
  (keccak-256 of `"correction:" + id`). Otherwise it says nothing about the chain.
- **Schema mirror** in `src/db/schema.ts`: the column, the trigger noted in a comment, the view's three columns,
  `stakeVoids` and `stakeAlerts`.

### Worker (`settle/`)

- **Adapters** (`chain.py` and `tron.py`):
  - `Stake.outcome` is decoded from `row[9]` (None, Hit, Miss or Void) and given a default, since tests build
    `Stake` by position.
  - `voidStake(uint256,uint8,bytes32)` goes into `ESCROW_ABI`, which Tron also uses: `tron.py` sets
    `contract.abi = ESCROW_ABI`.
  - `send_void(stake, code, ref)` re-reads the stake (it must be `Settled`, with the same claim hash), asks the
    contract first (a call on EVM, `_would_succeed` on Tron), then sends and returns the hash.
  - `correction_ref(id) = keccak(text="correction:" + id)`, used everywhere.
- **`void_corrected(conn, escrow, alerts, run)`**:
  - It runs in `run_once` after `settle_confirmed` and before `finish_stakes`.
  - It reads every claim inside the horizon with a `claim_hash`, whatever the outbox state, joined to
    `published_verdicts`. For each stake it applies the matrix.
  - Ledger: insert the `sending` row first, send, `array_append` the hash at once, then `wait_mined`. A timeout
    (`TimeExhausted`) leaves the row `sending`. A revert re-reads the stake and acts on what it now is.
  - The whole step sits in `try/except` (database and chain errors). An error is logged and alerted, and the pass
    goes on to `finish_stakes` (FR-1110).
- **`finish_stakes`**: unchanged in what it pays. A payout is due only after the hold, when no void can land, so it
  needs no guard; the void step reports a superseded payout. One claim's failed read skips only that claim.
- **Alerts**: `run_once` and `main` pass the `Alerts` object along. A per-stake alert is raised only when its
  `stake_alerts` row is inserted. Its Sentry fingerprint is `[event, network, escrow, stake_id]`, so each stake gets
  its own issue.

### Documents

- `docs/settlement-policy.md`: the referee voids a corrected verdict inside the hold, with the correction's code. The
  guardian voids by hand where the referee cannot (no code, or a lost key). After the hold the original outcome is
  paid. The boundary race is an accepted limit.
- `specs/007-usdt-tron/tasks.md` T715: it must keep this invariant.
- ADR 015. `assessment.md` C1 is closed, with its limit.

## Accepted limitation

`payout()` is permissionless the moment the hold ends. A void not mined by then can lose to anyone's `payout()`,
the worker's own included once its void is no longer in flight. Making that impossible needs an oracle-confirmed
payout, which gives up "anyone can finish without the operator". That is not done here.

## Phases

1. **Failing tests.** The worker matrix on anvil v1 and v2, partial settlement included, run through `run_once`.
   Node tests for codes, triggers, the hourly check and the CLI. Existing fixtures updated to carry a code.
2. **Database and Node.** The migration and schema mirror, the writers and CLI, the hourly check, the second read,
   and the claim page.
3. **Adapters.** `Stake.outcome`, `send_void` and `correction_ref`, on EVM and Tron.
4. **Worker.** `void_corrected`, the ledger, the `finish_stakes` guard, alerts, and error isolation.
5. **Tron.** An adapter unit test, plus `scripts/e2e_tron.py` extended to a local database and `run_once`, on a
   minutes-scale Nile deployment. Needed before Tron goes live.
6. **Documents and verification.**

## Rollout

1. Count production corrections, read-only: all; `posted_at is null or posted_tweet_id is null`; and
   `to_outcome = 'void' and decided_by <> 'human'`. Record the numbers.
2. Not within an hour of Monday 04:31 UTC, and with no hand correction in flight: apply `0032` with the allow-listed
   command.
3. Deploy with `deploy/deploy.sh`.
4. Restart every worker by hand (`systemctl restart vaticeno-settle vaticeno-settle@<market>` for each market),
   because `deploy.sh` starts the workers but never restarts them.
5. A worker still on old code ignores the new tables and behaves as before. The new Node code needs the migration,
   as every earlier one has.
