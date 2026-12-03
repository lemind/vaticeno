# Plan: VOIDs a person checks, and the author's side

**Spec**: `specs/008-voids-and-sides/spec.md`

- **VOID review (FR-801)**, `src/resolve/resolver.ts`: a final VOID from the rule table is written as
  `needs_human` with `arbiter_notes` "void proposed: <reason>"; `review:list` shows it, `resolve:manual` decides
  it. `src/cli/seeds.ts` scores a proposed VOID as void, since the pipeline's answer is unchanged.
- **The author's side (FR-802)**: `normalize.v8.md`, the criterion keeps the author's "not"; `NORMALIZE_VERSION` v8.
- **Price "won't" (FR-803)**: `window_mode` gains `every_day` (`src/contract/schema.ts`); `comparePriceWindow`
  (`src/resolve/price-evidence.ts`): a known close past the line is MISS, HIT needs every close, a gap is pending;
  the reply reads "every day until <deadline>" (`src/contract/render.ts`); v8 maps "won't hit X" to the opposite
  comparison with `every_day`.

## Tests

Resolver: a VOID goes to review, never to X. Price: every-day HIT, MISS on the day past the line, equal is past
it, a gap is pending, the reply text.
