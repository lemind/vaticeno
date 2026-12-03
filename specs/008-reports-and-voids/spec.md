# Feature Specification: The issuer's report, and VOIDs a person checks

**Created**: 2026-12-03 · **Status**: Draft (owner review)

**Input**: Owner, 2026-12-03, on 2remg: "check about svenska taxes. void. all voids should be under
investigation" and "fix code so same void next time get hit".

2remg ("the Svenska techbranschen report shows tax revenue over 200 billion SEK", deadline 2026-12-01) went out
VOID on 2026-12-03. The issuer's 2026 page was read but only announces the report; the figure, SEK 220 billion,
is in the PDF it links. The bot refuses PDFs and never opens a page's links. The only other number, tt.se's
194 billion, was the 2025 edition and rightly failed the window. The right verdict was HIT.

## Requirements

- **FR-801**: A VOID is never published without a person. The resolver flags it for review with the reason it
  proposes; the operator confirms it or decides HIT or MISS.
- **FR-802**: A source document in PDF is read like a page: its text is judged and gated the same way. A PDF with
  no readable text (scanned, encrypted) is unreadable, as an empty page is, never an outage.
- **FR-803**: When a page on the contract's named source (the locator's site) does not settle the claim, the PDF
  documents it links on that same site are read too, at most two per run. They pass every gate as any page does.
  Documents on other sites are not followed.

- **FR-804**: The recorded criterion is the author's call, its "not" included, so HIT means the author was right.
  4eq45 ("Elon doesn't answer by the end of the year") was recorded as "Elon Musk replies to the author":
  the instructions never said which side the criterion takes, and the author is always recorded as agreeing.

- **FR-805**: A crypto price that won't get somewhere ("BTC won't hit 150k by EOY") is recorded as every daily
  close in the window staying on the author's side: one close past the line is a MISS, HIT needs every close.
  Before, the price terms said "closes above 150k", whatever the criterion text said, and only they are judged.

## Success criteria

- **SC-801**: No VOID reaches X without the operator's decision.
- **SC-802**: 2remg, re-judged, is HIT from the issuer's report.

## Out of scope

A figure beyond the first 40,000 characters of a document (what the judge reads).
