# Data model: One authoritative place per rule

Additive only (migration `0031_published_verdicts`). Every other table is unchanged.

## View `published_verdicts` (security_invoker)

One row per claim whose resolution is final.

| Column | From | Meaning |
|---|---|---|
| `claim_id` | resolutions | the claim |
| `resolution_id` | resolutions.id | the frozen decision |
| `outcome` | `coalesce(corrections.to_outcome, resolutions.outcome)` | **the** published verdict |
| `decided_outcome` | resolutions.outcome | what was decided before any correction |
| `corrected` | `corrections.id is not null` | whether a correction replaced it |
| `decided_by` | resolutions | evidence, arbiter or human (of the decision) |
| `decided_at` | resolutions | when it was decided |
| `void_reason` | resolutions, null whenever the claim has a correction | why a VOID is void |
| `deciding_evidence_id` | the correction's when it names one, else the resolution's | what the verdict rests on |

Readers: `status_ro` and `settle_rw` get SELECT on the view, and on `corrections` with a policy.

## Constraint `resolutions_void_needs_human_check` (NOT VALID)

`review_status <> 'final' OR outcome IS DISTINCT FROM 'void' OR decided_by = 'human'`. It checks inserts and
updates. VOIDs published before 2026-12-03 stay as they are.

## Column `claims.verdict_withheld`

`text`, null by default, `CHECK (verdict_withheld IN ('stopped'))`. It is set in the same update as
`verdict_reply_at` when the verdict is deliberately not posted. With it set, the owed-work audit does not
count the verdict as owed.

## State machines

Unchanged. `settlement_outbox` gains no state: a mismatch after a correction uses the existing
`pending → failed` path (the worker), and the stakes refund at the timeout.
