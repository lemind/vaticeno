# Tasks: VOIDs a person checks, and the author's side

**Input**: `specs/008-voids-and-sides/spec.md`, `plan.md`

## Phase 1: VOIDs a person checks

- [x] T801 A final VOID is flagged `needs_human` with "void proposed: <reason>" (`src/resolve/resolver.ts`); seeds
  score it as void (`src/cli/seeds.ts`); the resolver test asserts it never publishes.

## Phase 2: the author's side

- [x] T802 `normalize.v8.md`: the criterion is the author's call with its "not" (FR-802); `NORMALIZE_VERSION` v8.
- [x] T803 Review of T802: a price claim is judged from its price terms, never the criterion text, so "won't hit"
  stayed "closes above". New `window_mode` `every_day` (`src/contract/schema.ts`, `src/resolve/price-evidence.ts`,
  `src/contract/render.ts`), the v8 rule for it, and a neutral example in place of a real handle. Tests in
  `src/resolve/price-evidence.test.ts`.

## Phase 2a: review 2026-12-03

- [x] T805 The rule holds where the verdict is posted, not only in the resolver: `deliverVerdicts`
  (`src/bot/verdicts.ts`) never posts a VOID unless a person decided it (`decided_by` human), whatever wrote the
  row. The query leaves any other one out, so it takes no slot and alerts nothing; since the resolver sends every
  VOID to review first, such a row predates it and is never posted (review 2026-12-04). The test runs the posting path.

## Phase 3: ship

- [ ] T804 Deploy; 4eq45 (locked the wrong way round) handled as the owner decides.
