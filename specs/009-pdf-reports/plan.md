# Plan: The issuer's report is read

**Spec**: `specs/009-pdf-reports/spec.md`

## Design

- **PDF reading (FR-901)**, `src/resolve/fetch.ts`: branch on content type. HTML → `visibleText` (as today);
  `application/pdf` → `pdfText`, read page by page, stopping at `MAX_TEXT_CHARS`, so a large report never loads
  whole. PDF download cap 20 MB (HTML stays 3 MB). `FetchedPage` gains `extractor` (`visible-text.v1` |
  `pdf-text.v1`): the page-text CLI and the seeds output name each page's own; the shadow candidate names both
  (`EXTRACTOR_VERSION` = `visible-text.v1+pdf-text.v1`), so its go-live count starts again.
- **The issuer's documents (FR-902)**: `FetchedPage` gains `documents`: PDF links on an HTML page, absolute, same
  registrable domain, deduplicated, at most 3; replay entries record them. `src/resolve/web-evidence.ts`: after
  judging a page on the locator's domain that did not settle, queue its documents, at most 2 per run, outside
  `MAX_PAGES`; judged and gated unchanged.
- judge.v8 (T908): a report's `event_date` is its publication date; judge.v7 dated 2remg's report by its tax year.

## Limits (review 2026-12-03)

- **Resources**: the 20 MB cap counts bytes as they arrive, never `Content-Length`. Pages are read one at a time
  with `getPage` and text content, never `extractText` (it reads every page), stopping at `MAX_TEXT_CHARS` or 60
  pages; `maxImageSize` set and no image decoding; 10 s per document, and a timeout destroys the parse; one PDF
  parsed at a time in the process.
- **Where the numbers come from**, measured on the server 2026-12-04 with the 13.6 MB TechSverige report: download
  0.84 s, open and read about 1.5 s, peak memory 79 → 148 MB, 177 MB available. 10 s and the 15 s fetch deadline
  follow from that. UNRECONCILED, chosen and not measured: 20 MB (about 100 MB scaled from 13.6 MB), 60 pages (the
  character budget usually stops first), 5 redirects (a search redirect plus a site's own take two), 3 PDF links
  kept per page and 2 followed per run (FR-902).
- **Redirects**: a linked document is checked again at its final URL: off the locator's registrable domain, it is
  dropped. Every fetch, page or document, refuses a host that resolves to a private, loopback or link-local
  address, in any IPv4 or IPv6 spelling, at each redirect; the fetcher had no such check.
- **Unreadable is not an outage**: a scanned PDF with no text layer, a password-protected one and a corrupt one
  are unreadable, as an empty page is. HTTP errors, timeouts and dropped connections keep today's retry.

## Dependency

`unpdf` 2.2.1, pinned exact, no dependencies of its own. Reason: Node cannot read PDF text and the server has no
PDF tool.

## Risk

Memory: measured on the server after deploy (T905), on that report alone: about 69 MB for the document with
177 MB available. Not measured during a resolver run; one PDF at a time keeps a second one from adding to it.

## Tests

Unit: a small committed PDF read; empty, scanned (no text layer), password-protected and corrupt PDFs each
unreadable, never an outage; the byte cap with a lying `Content-Length`; the page cap; link extraction (relative,
other site dropped, cap); a redirect off the site dropped; a private address refused.
Integration: issuer page silent + linked PDF HIT → HIT; another site's PDF not followed; an unreadable document
is no outage; the budget of 2.
