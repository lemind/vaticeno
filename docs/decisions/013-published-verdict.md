# 013 — The published verdict is one view, and money follows it

**Date**: 2026-12-05 · **Decided by**: architecture review (spec 010) · **Status**: implemented (1.17.2, spec 010), awaiting the owner's review ·
**Relates to**: `docs/architecture/assessment.md` class D, 001 FR-035 (corrections), 008 FR-801 (VOID
waits for a person), 003 FR-028a (the worker reads the verdict from its own table)

## What triggered it

A claim's published verdict is a rule: the final resolution, unless a correction replaced it. Each surface
wrote its own query for it, and they disagree. The pages apply corrections. The home page, the Friday record
and the status page do not. Settlement does not, so a correction written after a stake verdict was
confirmed does not stop the worker paying out the outcome it replaced. "A VOID waits for a person" was
added to the resolver and then, separately, to the verdict job, because each writer and reader enforces it
on its own.

## The decision

- Migration `0031` adds the view `published_verdicts` (`security_invoker`): one row per claim with a final
  resolution, carrying `outcome` (the correction's, if any), `decided_outcome` (the resolution's),
  `corrected`, `decided_by`, `decided_at`, `void_reason` and `deciding_evidence_id` (the correction's
  evidence when it names one).
- Every reader of "the verdict" uses it: the claim, author, wager and home pages, the Friday record, the
  status page, the settlement confirmation in Node and the settlement worker in Python. `settle_rw` and
  `status_ro` get SELECT on the view and on `corrections`, with a policy, as for every table they read.
- Settlement confirmation writes the published outcome into the outbox. The worker compares the row with
  the published outcome. A correction that lands after confirmation, while the row is still `pending`, therefore
  stops the verdict being written to the chain (the worker's mismatch path: `failed`; the stakes refund at the
  timeout). **A correction after the verdict is on the chain is not covered** (finding C1, below).
- `resolutions_void_needs_human_check`: `review_status <> 'final' or outcome <> 'void' or decided_by =
  'human'`, added `NOT VALID`. VOIDs written before 2026-12-03 were already published and stay as they
  are; every new or updated row is checked. The resolver and the verdict job keep their own early checks,
  the repository's usual pattern (code refuses early, the database is the authority), as with
  `transitions.ts` and its trigger.

## What changes in behaviour (intended)

- The home page counts and the Friday record count a corrected claim by its corrected outcome.
- A stake verdict corrected after confirmation but **before the worker writes it to the chain** is not written;
  its stakes refund at the timeout.

## Open: finding C1 (review, 2026-12-05)

Once the worker has sent `settle()`, the stake is `Settled`, the 72-hour hold runs, and after it `payout()` pays the
on-chain outcome to whoever calls it, the worker's own `finish_stakes` included. Only `voidStake()` (oracle or
guardian, inside the hold) stops it. No code sends it, and no alert tells the guardian a staked verdict was
corrected. ADR 015 and spec 011 close it, as far as the contract allows.

## Alternatives considered

- **A table kept by triggers.** It can drift from its sources, and the view is cheap at this size.
- **The worker reads `corrections` itself.** That would be a fifth copy of the rule, in a second language.
- **Rewrite the outbox outcome when a correction lands.** It would move money on a verdict nobody has
  reconfirmed. The settlement policy holds a disputed verdict instead; the mismatch path is that hold.

## Risks

The worker needs the new grants before it reads the view. The migration runs before the deploy (README),
and a worker still on old code keeps comparing with `resolutions`, as it does today.
