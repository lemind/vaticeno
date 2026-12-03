# Feature Specification: VOIDs a person checks, and the author's side

**Created**: 2026-12-03 · **Status**: Built, not deployed

**Input**: Owner, 2026-12-03: "all voids should be under investigation" (on 2remg, a VOID that had its answer in
a PDF; reading PDFs is spec 009), and 4eq45, "Elon doesn't answer by the end of the year", recorded as "Elon Musk
replies to the author".

## Requirements

- **FR-801**: A VOID is never published without a person. The resolver flags it for review with the reason it
  proposes; the operator confirms it or decides HIT or MISS.
- **FR-802**: The recorded criterion is the author's call, its "not" included, so HIT means the author was right.
  The instructions never said which side the criterion takes, and the author is always recorded as agreeing.
- **FR-803**: A crypto price that won't get somewhere ("BTC won't hit 150k by EOY") is recorded as every daily
  close in the window staying on the author's side: one close past the line is a MISS, HIT needs every close.
  Before, the price terms said "closes above 150k", whatever the criterion text said, and only they are judged.

## Success criteria

- **SC-801**: No VOID reaches X without the operator's decision.
- **SC-802**: A "won't" prediction, plain or about a price, is recorded on the author's side.
