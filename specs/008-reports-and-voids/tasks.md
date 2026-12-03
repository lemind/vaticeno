# Tasks: The issuer's report, and VOIDs a person checks

**Input**: `specs/008-reports-and-voids/spec.md`, `plan.md`

## Phase 1: VOIDs a person checks

- [x] T801 A final VOID is flagged `needs_human` with "void proposed: <reason>" (`src/resolve/resolver.ts`); seeds
  score it as void (`src/cli/seeds.ts`); the resolver test asserts it never publishes.

## Phase 1a: the author's side

- [x] T809 `normalize.v8.md`: the criterion is the author's call with its "not" (FR-804); `NORMALIZE_VERSION`
  v8.
- [x] T810 Review of T809: a price claim is judged from its price terms, never the criterion text, so "won't hit"
  stayed "closes above". New `window_mode` `every_day` (`src/contract/schema.ts`, `src/resolve/price-evidence.ts`,
  `src/contract/render.ts`), the v8 rule for it, and a neutral example in place of a real handle. Tests in
  `src/resolve/price-evidence.test.ts`.

## Phase 2: the issuer's report

- [ ] T802 `unpdf@2.2.1` added; `pdfText` in `src/resolve/fetch.ts`: content-type branch, 20 MB cap, stop at
  `MAX_TEXT_CHARS`; `extractor` per page (seeds, shadow, page-text CLI read it from the page).
- [ ] T803 `documents` on `FetchedPage`: same-site PDF links of an HTML page, absolute, at most 3; kept in replay.
- [ ] T804 `gatherWebEvidence` follows the locator site's documents when its page did not settle, at most 2.
- [ ] T805 Tests: the unit and integration cases in plan.md.
- [ ] T806 Peak memory measured on the 13 MB report; the number written here.
- [ ] T807 Docs: README (a VOID waits for a person; PDFs are read), CHANGELOG 1.16.1, `.specify/feature.json`
  and `CLAUDE.md` name feature 008.

## Phase 3: 2remg

- [ ] T808 Deploy; `verdict:recheck --slug 2remg --rejudge` (paid, ~3¢) → HIT; the correction written and posted.
