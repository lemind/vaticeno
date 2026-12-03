# Plan: The issuer's report, and VOIDs a person checks

**Spec**: `specs/008-reports-and-voids/spec.md`

## Design

- **VOID review (FR-801)**, `src/resolve/resolver.ts`: a final VOID from the rule table is written as
  `needs_human` with `arbiter_notes` "void proposed: <reason>"; `review:list` shows it, `resolve:manual` decides
  it. `src/cli/seeds.ts` scores a proposed VOID as void, since the pipeline's answer is unchanged.
- **PDF reading (FR-802)**, `src/resolve/fetch.ts`: branch on content type. HTML → `visibleText` (as today);
  `application/pdf` → `pdfText`, read page by page, stopping at `MAX_TEXT_CHARS`, so a large report never loads
  whole. PDF download cap 20 MB (HTML stays 3 MB). `FetchedPage` gains `extractor` (`visible-text.v1` |
  `pdf-text.v1`), replacing the one `EXTRACTOR_VERSION` in seeds, shadow and the page-text CLI.
- **The issuer's documents (FR-803)**: `FetchedPage` gains `documents`: PDF links on an HTML page, absolute, same
  registrable domain, deduplicated, at most 3; replay entries record them. `src/resolve/web-evidence.ts`: after
  judging a page on the locator's domain that did not settle, queue its documents, at most 2 per run, outside
  `MAX_PAGES`; judged and gated unchanged.
- No judge instruction change unless a test shows the date window fails on a report.

## Dependency

`unpdf` 2.2.1, pinned exact, no dependencies of its own. Reason: Node cannot read PDF text and the server has no
PDF tool.

## Risk

Memory: the server has about 140 MB free; TechSverige's report is 13 MB. Peak RSS is measured before deploy.

## Tests

Unit: a small committed PDF read; an empty PDF unreadable; link extraction (relative, other site dropped, cap).
Integration: a VOID goes to review, not to X; issuer page silent + linked PDF HIT → HIT; another site's PDF not
followed; an unreadable document is no outage; the budget of 2.
