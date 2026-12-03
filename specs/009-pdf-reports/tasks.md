# Tasks: The issuer's report is read

**Input**: `specs/009-pdf-reports/spec.md`, `plan.md`

## Phase 1: the issuer's report

- [ ] T901 `unpdf@2.2.1` added; `pdfText` in `src/resolve/fetch.ts`: content-type branch, 20 MB cap, stop at
  `MAX_TEXT_CHARS`; `extractor` per page (seeds, shadow, page-text CLI read it from the page).
- [ ] T902 `documents` on `FetchedPage`: same-site PDF links of an HTML page, absolute, at most 3; kept in replay.
- [ ] T903 `gatherWebEvidence` follows the locator site's documents when its page did not settle, at most 2.
- [ ] T904 Tests: the unit and integration cases in plan.md.
- [ ] T905 Peak memory measured on the 13 MB report; the number written here.
- [ ] T906 Docs: README (PDFs are read), CHANGELOG entry for this pull request.

## Phase 2: 2remg

- [ ] T907 Deploy; `verdict:recheck --slug 2remg --rejudge` (paid, ~3¢) → HIT; the correction written and posted.
