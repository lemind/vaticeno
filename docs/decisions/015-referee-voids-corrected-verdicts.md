# 015 — The referee voids a verdict corrected inside the hold

**Date**: 2026-12-05 · **Decided by**: review of spec 010 (finding C1), approved by the owner · **Status**: accepted (owner, 2026-12-05), built in spec 011 ·
**Relates to**: ADR 013, `docs/settlement-policy.md`, `contracts/src/EscrowV2.sol`, spec 011, spec 007 T715

## What triggered it

Once a verdict is on chain (`settle()`), the 72-hour hold runs. After it, `payout()` pays the on-chain outcome to
whoever calls it, the worker included. A correction in the database never reached the chain: no code sent
`voidStake()`, and no alert told the guardian, whom the settlement policy charges with voiding by hand. Worse, the
only automatic source of corrections, the Monday recheck, mostly runs after a hold has ended.

## The decision

- The referee (the worker's oracle key) voids every unpaid stake whose on-chain outcome differs from the published
  verdict while the hold lasts. It uses the correction's reason code (1 source value, 2 resolver defect, 3 evidence
  fails the contract) and a hash of the correction's id as evidence. The contract already allows the oracle to
  void.
- Corrections for claims with a stake in its hold are looked for every hour, from stored evidence, for free, so they
  arrive while the hold still lasts.
- Every new correction carries that code, and a correction to VOID must be decided by a person. The database
  enforces both on insert.
- The guardian keeps its role: it voids by hand where the referee cannot (a correction without a code, the
  referee's key lost). The owner is alerted once per such stake, with the time its hold ends.
- After the hold, the on-chain outcome is final and the worker pays it by the contract's rules, as the policy
  already says for source corrections. The owner is told once when a superseded verdict is paid this way.
- Spec 007's planned contract (T715, no referee `settle()`) must meet the same invariant by its own design.

## Alternatives considered

- **Alert only, the guardian voids.** Every corrected stake would depend on a person acting within 72 hours, often
  less once the correction is found. This stays as the fallback only for corrections without a code.
- **The worker never pays a superseded verdict, even after the hold.** It changes nothing on chain, since anyone can
  call `payout()` (the wager page has the button). It would only put off the result the policy calls final.
- **An oracle-confirmed payout after the hold** (a contract change). It would close the boundary race, but finishing
  would then depend on the operator, which the contract was designed to avoid. Not done.

## Accepted limitation

A correction that arrives near the end of the hold, or a void not mined in time, can lose to a permissionless
`payout()`. Automatic voiding and the hourly check narrow the gap; they do not close it.
