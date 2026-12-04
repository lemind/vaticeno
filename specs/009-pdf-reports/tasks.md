# Tasks: The issuer's report is read

**Input**: `specs/009-pdf-reports/spec.md`, `plan.md`

## Phase 1: the issuer's report

- [x] T901 `unpdf@2.2.1` added; `pdfText` in `src/resolve/fetch.ts`: content-type branch, the limits in plan.md
  (bytes counted as read, page by page, 60 pages, `maxImageSize`, 10 s, one at a time), stop at `MAX_TEXT_CHARS`;
  `extractor` per page (seeds, shadow, page-text CLI read it from the page).
- [x] T901a Every fetch refuses private, loopback and link-local addresses, at each redirect; a document's final
  URL off the locator's domain is dropped.
- [x] T902 `documents` on `FetchedPage`: same-site PDF links of an HTML page, absolute, at most 3; kept in replay.
- [x] T903 `gatherWebEvidence` follows the locator site's documents when its page did not settle, at most 2.
- [x] T904 Tests: the unit and integration cases in plan.md.
- [x] T905 Peak memory measured on the 13 MB report, 2026-12-03, locally: the process at 81 MB rose to 152 MB
  peak (about 70 MB for the document), 0.37 s, 39,583 characters read, the figure at character 8,044. On the server
  2026-12-04 (after deploy, not before as the plan asked): 79 → 148 MB peak, about 1.5 s, download 0.84 s, 177 MB
  available. Not measured during a resolver run.
- [x] T906 Docs: README (PDFs are read), CHANGELOG entry for this pull request.

## Phase 2: 2remg

- [x] T907 Deploy; `verdict:recheck --slug 2remg --rejudge` (paid, ~3¢) → HIT; the correction written and posted.
  Checked 2026-12-03: 2remg has no wager markets (no settlement rows), so nothing settled on-chain as VOID.
  Done 2026-12-03 after T908: the report PDF passed every gate, HIT 220 billion SEK; correction posted (reply
  2128578049599824379). Three rejudges, about 25¢.
- [x] T908 judge.v8: a report's `event_date` is its publication date (month only → the first day), never the
  period its figures cover. judge.v7 read the PDF's HIT but dated it 2025-12-31 (the tax year), so `in_window`
  dropped it.
- [x] T909 Review 2026-12-04: an IPv4 address written as IPv6 (`[::ffff:7f00:1]`) passed the address check, now a
  `BlockList`; a PDF timeout destroys the parse; each limit says where its number comes from or is UNRECONCILED; a
  machine VOID never takes a verdict slot; seeds take the extractor from the fetcher.
