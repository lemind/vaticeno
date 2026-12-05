# Feature Specification: A corrected verdict is voided on chain

**Feature Branch**: `010-architecture-refactor` (follow-up, same pull request) · **Created**: 2026-12-05 ·
**Revised**: 2026-12-05, after the consistency review · **Status**: Draft · **Decision**:
[ADR 015](../../docs/decisions/015-referee-voids-corrected-verdicts.md)

**Input**: review of spec 010, finding C1 (`docs/architecture/assessment.md`). A verdict can be corrected after the
worker has written it to the chain. Nothing then stops the escrow paying the outcome the bot has withdrawn: no
code sends `voidStake()`, no alert tells the guardian, and the worker itself calls `payout()` once the 72-hour
hold has passed.

## The invariant

> A correction to a verdict already recorded on chain triggers an on-chain void of every affected unpaid stake
> while the 72-hour hold permits it. Inside the hold nobody can pay out, by the contract's own rule. After the
> hold, the original on-chain outcome is final and is paid by the contract's rules.

The feature's work is therefore three things: catch corrections while the hold still lasts, void every affected
stake in time, and never send a void twice or lose track of one.

## Scope: which contracts

This feature covers the escrows that exist today, where the referee sends `settle()` and a stake then sits
`Settled` for 72 hours: Escrow v1 (Base Sepolia), EscrowV2 on Base and Arbitrum One, and EscrowV2 built for Tron.
Spec 007's planned version (FR-012, T715–T716: users submit the signed verdict with the payout, and the worker
stops paying) has no referee `settle()`. It must carry the same invariant by its own design. That is a
requirement on T715, recorded there, and not something this feature builds.

## User Scenarios & Testing

### User Story 1 — A stake whose verdict is corrected inside the hold is refunded, not paid (Priority: P1)

Two people stake on a claim. The bot records HIT on chain. Inside the 72-hour hold the verdict is corrected to
MISS. Both people get their own stake back; neither is paid on an outcome the bot no longer stands behind.

**Independent Test**: on a local chain, settle HIT, write a correction with a reason code, and run the worker
(`run_once`). The stake is `Voided`, both sides are refunded, and a later `payout()` by anyone reverts.

**Acceptance Scenarios**:
1. **Given** a stake settled HIT and inside its hold, **When** the verdict is corrected to MISS with a reason code,
   **Then** the worker voids it with that code, and both stakes are refunded.
2. **Given** the same with MISS corrected to HIT, **Then** the same.
3. **Given** a person's correction to VOID, **Then** the stake is voided too.
4. **Given** a correction with no reason code (written before this feature), **Then** no void is sent, and the owner
   is alerted once with the time the hold ends, so the guardian can void by hand. If nobody acts, the original
   outcome is paid after the hold.
5. **Given** a void that was broadcast and is not mined yet, **When** the worker runs again, **Then** no second void
   is sent. Once mined, it is recorded as done.
6. **Given** a void dropped by the network, or a worker that died before saving the transaction, **When** the worker
   runs again inside the hold, **Then** it sends the void again. After the hold it records the void as late and
   alerts.
7. **Given** a claim staked on two markets, **Then** each market's worker voids its own stakes, independently.
8. **Given** a claim whose settlement row is `pending` or `failed` while some of its stakes are already `Settled` on
   chain (a run that died halfway, or a settle still in flight when the correction landed), **Then** those stakes
   are voided like any other.

### User Story 2 — Corrections are found while the hold still lasts (Priority: P1)

The weekly recheck runs on Mondays, which misses most 72-hour holds. A claim with a stake in its hold is
re-decided from its stored evidence every hour, for free, so a correction is written while it can still act.

**Acceptance Scenarios**:
1. **Given** a claim with a `Settled` stake inside its hold, **When** today's rules decide its stored evidence
   differently, **Then** the correction is written within the hour, with its reason code, and voided on the next
   worker pass.
2. **Given** a correction that arrives too late anyway (the owner's hand correction after the hold), **Then** no void
   is attempted. The original outcome is paid, and the owner is told once.

### User Story 3 — What is already finished stays finished (Priority: P1)

**Acceptance Scenarios**:
1. **Given** a stake already `Refunded` (an on-chain VOID refunds at once), `Voided` or `Expired`, **When** its
   verdict is corrected, **Then** nothing is sent.
2. **Given** a stake already `Paid`, **When** its verdict is corrected, **Then** nothing is sent. The owner is told
   once that the payment stands.
3. **Given** a correction while every stake is still `Matched` (before `settle()`), **Then** spec 010's mismatch
   protection applies: nothing is settled, and the stakes refund at the timeout.

### User Story 4 — Every correction says why, in a form the chain can carry and anyone can check (Priority: P1)

Each new correction carries the contract's reason code: 1, a source corrected its value; 2, the bot's rules
decided wrongly; 3, the evidence does not meet the locked contract. Who decided (`decided_by`) stays a separate
fact.

**Acceptance Scenarios**:
1. **Given** a correction decided by the rules, **Then** the code is 2. A newer evidence run cannot show that a source
   changed: the second read before settlement stores one for every staked claim. Only a person names code 1 or 3.
2. **Given** the owner corrects by hand, **Then** `--code 1|2|3` is required, checked before any paid work; without
   it the command refuses to start.
3. **Given** any process, **When** it inserts a correction without a code, or a correction to VOID not decided by a
   person, **Then** the database refuses it. Older corrections stay as they are and can still be updated (marked
   posted).
4. **Given** a voided stake, **Then** the claim page shows the correction's code and the on-chain reference, so
   anyone can match the `Voided` event to it. The wager page already shows the stake as voided from the chain.

### Edge Cases

- **A correction close to the end of the hold.** `payout()` is open to anyone the moment the hold ends (`>=`;
  `voidStake` needs `<`). A void not mined by then can lose to a payout. This is an **accepted limitation**.
- **The chain or its node is down during the hold.** The worker retries every pass and alerts. It never records a
  void as done until the transaction is mined and succeeded.
- **A void can revert**: the hold ended while it waited, the guardian voided first, on v1 a side's token transfer
  was refused (v1 pushes, v2 credits), on Tron the transaction ran out of energy. The worker records the error,
  reads the stake again, and acts on what the chain now says.
- **A correction from VOID to HIT or MISS.** On chain the VOID already refunded both sides: nothing to do.
- **A correction is not corrected again**: one correction per claim (a database rule), so a void is never undone.
- **A market's contract is replaced** (`network-on.sh replace`): stake ids restart on the new contract, so every
  record is keyed by contract address as well as market.

## Requirements

- **FR-1101**: Each new correction carries a contract reason code (1, 2 or 3). The rules always write 2. Each hand path
  requires one from the person, checked before any paid step. The database refuses a new correction without a code
  and keeps older ones, which stay updatable.
- **FR-1102**: The database refuses a new correction to VOID unless a person decided it. A person can write one
  (`--outcome void`).
- **FR-1103**: A claim with a stake inside its hold is re-decided from its stored evidence every hour (free), and
  a difference is written as a correction (FR-1101).
- **FR-1104**: The worker reads each stake's on-chain outcome as well as its state, on every market (EVM v1 and v2,
  Tron), for every claim whose stakes can still be voided, whatever its settlement row's state.
- **FR-1105**: For a `Settled` stake inside its hold whose on-chain outcome differs from the published verdict: with
  a code, the worker voids it with that code and a reference derived from the correction's id (no text on chain);
  without a code, it alerts once.
- **FR-1106**: Nothing can pay a stake inside its hold (the contract's rule), so no void of ours can be overtaken
  there. After the hold a pending void can only revert, so the worker pays by the contract's rules, superseded or
  not, records any pending void as late, and alerts once that a superseded verdict was paid. A void the contract
  refuses inside the hold alerts the guardian at once, with the hold's end time.
- **FR-1107**: `Refunded`, `Voided`, `Expired` and `Paid` stakes are never acted on because of a correction.
- **FR-1108**: Each void is recorded before it is sent and its transaction reference right after broadcast. A void in
  flight is waited for; one dropped or never saved is sent again while the hold lasts; one the hold outran is
  recorded as late.
- **FR-1109**: The owner is alerted once per stake and per kind: void sent, void failed, void late, no code, paid
  despite a correction.
- **FR-1110**: An error in the void step never stops the worker's other steps (settling, payouts, refunds, expiries)
  for unrelated claims.
- **FR-1111**: The settlement policy states the referee voids a corrected verdict automatically inside the hold,
  states the boundary race as an accepted limitation, and states that after the hold the original outcome is paid.
- **FR-1112**: Spec 010's mismatch protection before `settle()` is unchanged. The second read before settlement
  compares with the published verdict, and a person's correction counts as the second look, as a person's verdict
  does.

## Key Entities

- **Correction** (existing): gains its contract reason code.
- **Stake void**: one per stake per contract. It records the correction it carries out, the code, every
  transaction reference, its state (sending, sent, late) and the last error.
- **Stake alert**: one per stake per contract per kind, so each alert reaches the owner once.

## Success Criteria

- **SC-1101**: In the worker tests on a local chain (EVM v1 and v2), every row of the plan's matrix holds through
  `run_once`: void sent where required, nothing sent where finished, no duplicate void, no payout while a void is
  in flight, and partial settlements voided.
- **SC-1102**: The corrected-HIT case on Tron Nile, end to end through the worker: the stake is `Voided` and both
  sides are refunded. This is required before Tron goes live, not before this pull request merges (Tron is paused).
- **SC-1103**: Spec 010's suite still passes. Its fixtures are updated only to carry a reason code on corrections.

## Assumptions

- `voidStake` has the same signature and rules in Escrow v1, v2 and the Tron build of v2. This was checked in the
  sources.
- The referee's key may void (`msg.sender == oracle`). No contract change is needed.
- Production's corrections are counted before migrating: all of them, unposted ones, and ones to VOID not decided
  by a person. The numbers go in the release notes.

## Out of scope

Changing EscrowV2's finality model. Spec 007's T715 contract, which must meet the invariant itself. Recording the
transaction hashes of payouts, refunds and expiries. The status page.
