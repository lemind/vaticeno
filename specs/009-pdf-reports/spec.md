# Feature Specification: The issuer's report is read

**Created**: 2026-12-03 · **Status**: Draft (owner review)

**Input**: Owner, 2026-12-03, on 2remg: "fix code so same void next time get hit".

2remg ("the Svenska techbranschen report shows tax revenue over 200 billion SEK", deadline 2026-12-01) went out
VOID on 2026-12-03. The issuer's 2026 page was read but only announces the report; the figure, SEK 220 billion,
is in the PDF it links. The bot refuses PDFs and never opens a page's links. The only other number, tt.se's
194 billion, was the 2025 edition and rightly failed the window. The right verdict was HIT.

## Requirements

- **FR-901**: A source document in PDF is read like a page: its text is judged and gated the same way. A PDF with
  no readable text (scanned, encrypted) is unreadable, as an empty page is, never an outage.
- **FR-902**: When a page on the contract's named source (the locator's site) does not settle the claim, the PDF
  documents it links on that same site are read too, at most two per run. They pass every gate as any page does.
  Documents on other sites are not followed.

## Success criteria

- **SC-901**: 2remg, re-judged, is HIT from the issuer's report.

## Out of scope

A figure beyond the first 40,000 characters of a document (what the judge reads).
