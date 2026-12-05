# Tasks: A corrected verdict is voided on chain

**Spec**: `spec.md` · **Plan**: `plan.md` · Task IDs `T1101`–`T1199`. Tests are required (SC-1101): written first,
through the real worker path (`run_once` on anvil), not helpers. Revised after the consistency review.

## Phase 1: Failing tests

- [ ] T1101 [US1] `settle/tests/test_worker.py`: settled HIT, corrected to MISS with code 2 inside the hold → after `run_once` the stake is `Voided`, both refunded, a `stake_voids` row `sent` with its hash; a third party's later `payout()` reverts (v1 and v2)
- [ ] T1102 [US1] MISS corrected to HIT; and a person's correction to VOID → voided
- [ ] T1103 [US1] partial settlement: stake A settled, the run dies before B, the row stays `pending`, then the verdict is corrected → A is voided; same with the row marked `failed`
- [ ] T1104 [US1] a correction with no code inside the hold → nothing sent, `correction_needs_code` once; after the hold → paid on the original outcome, `paid_superseded` once (two alerts, one stake)
- [ ] T1105 [US1] void broadcast and not mined (`evm_setAutomine` off, `wait_mined` patched to time out, automine restored in `finally`) → next pass sends nothing and pays nothing; once mined → `sent`. A dropped void (the stored hash unknown to the node) inside the hold → sent again
- [ ] T1106 [US1] the claim on two networks (`chain` and `w3_other`) → each worker voids its own stake; one node down → the other still voids
- [ ] T1107 [US3] `Refunded` (on-chain VOID), `Voided`, `Expired` and `Paid` stakes with a later correction → nothing sent; `Paid` alerts once
- [ ] T1108 [US1] a database error inside the void step (a dropped grant) → `finish_stakes` still pays out an unrelated claim
- [ ] T1109 [US1] the same stake id on a replaced contract (two escrows, one network key) → each has its own `stake_voids` row
- [ ] T1110 [P] [US4] `tests/integration/db.test.ts`: an insert without `chain_reason` is refused; a VOID decided by `evidence` is refused even with a code; a human VOID is accepted; an old correction (null code, inserted with the trigger disabled) can still be marked posted; a set code cannot change; the RLS count includes the new tables
- [ ] T1111 [P] [US2] `tests/integration/resolver.test.ts`: the hourly check corrects a staked claim in its hold with code 2; from a run stored after the verdict → code 1; a claim outside the hold is left to the weekly run
- [ ] T1112 [P] [US4] CLI: `--correct` without `--code` refuses before any paid call; `--outcome void` writes a human VOID
- [ ] T1113 [P] [US1] `tests/integration/published-verdict.test.ts`: the second read compares with the corrected outcome; a person's correction skips it

## Phase 2: Database and Node

- [ ] T1114 `drizzle/0032_corrected_settlements.sql` (+ journal, `-- Down:`) per the plan: column, insert trigger, frozen code, view with `WITH (security_invoker = true)`, `stake_voids`, `stake_alerts`, RLS and grants
- [ ] T1115 `src/db/schema.ts` mirror; truncate lists in `tests/integration/helpers.ts` and `settle/tests/test_worker.py` include the new tables
- [ ] T1116 Existing fixtures carry a code: raw inserts in `settle/tests/test_worker.py` and `tests/integration/{verdicts,wager,pages,content,reply-gate,published-verdict}.test.ts`, and `resolver.test.ts` writer calls
- [ ] T1117 [US4] `src/resolve/recheck.ts`: `chainReason` on both writers (computed 1 or 2 for the rules; given by hand); `correctByHand` accepts VOID
- [ ] T1118 [US2] `src/resolve/recheck.ts` `correctStakedInHold` + `src/jobs/scheduler.ts` resolve job calls it after confirmation
- [ ] T1119 [US4] `src/cli/verdict-recheck.ts`: `--code` checked first; `--outcome void --void-reason`
- [ ] T1120 [US1] `src/resolve/settlement.ts`: second read against the published outcome; `corrected_by` decides who already looked
- [ ] T1121 [P] [US4] `src/web/claim-page.ts`: the correction's code and on-chain reference

## Phase 3: Adapters

- [ ] T1122 [P] `settle/chain.py`: `Stake.outcome` (with a default), `voidStake` in `ESCROW_ABI`, `send_void()`, `correction_ref()`
- [ ] T1123 [P] `settle/tron.py`: `Stake.outcome`, `send_void()` with `_would_succeed("voidStake(uint256,uint8,bytes32)", …)`; `settle/tests/test_tron.py` stub gains `voidStake`

## Phase 4: Worker

- [ ] T1124 [US1] `settle/worker.py`: `void_corrected()` per the matrix, horizon-bounded, all outbox states, ledger as planned, errors isolated
- [ ] T1125 [US1] `finish_stakes`: no payout while our void is in flight; `paid_superseded` alert
- [ ] T1126 [US1] alerts passed from `main` through `run_once`; per-stake fingerprint; `stake_alerts` dedupe; T1101–T1109 pass

## Phase 5: Tron

- [ ] T1127 `scripts/e2e_tron.py`: a local database, a claim whose slug hash is the stake's, a correction with code 2, and `run_once` on a minutes-scale Nile deployment; the stake ends `Voided`, both refunded. Required before Tron goes live (SC-1102), not for this pull request

## Phase 6: Documents and verification

- [ ] T1128 [P] `docs/settlement-policy.md`: the referee voids inside the hold; after the hold the original outcome is paid; the boundary race; the guardian's manual role
- [ ] T1129 [P] ADR 015 accepted; `assessment.md` C1 closed with its limit; ADR 013's note updated
- [ ] T1130 CHANGELOG 1.17.2 entry edited in place; full suite recorded in `specs/011-corrected-settlements/verification.md`
- [ ] T1131 Rollout per plan: production counts (read-only), migration outside the Monday window, deploy, restart every worker by hand

## Dependencies

Phase 1 → 2 → 3 → 4 → 6. T1110–T1113 can run beside T1101–T1109. T1122 and T1123 in parallel. Phase 5 can
follow later: Tron is paused before mainnet (`ENABLE_TRON` off), and real money runs on EVM.
