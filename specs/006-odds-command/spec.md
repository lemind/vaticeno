# Feature Specification: `@vaticeno odds` — approximate bookmaker odds on request

**Feature Branch**: `odds-command`

**Created**: 2026-11-19

**Status**: Draft

**Input**: Owner, 2026-11-19: "we write `@vaticeno odds`, you go to two or three bookmakers, get approximate odds and
reply with them" — fractional (2:1, 1:2) with decimal beside it (3.00, 1.50), no American odds; for a race the first five and a range for the rest; no bookmaker
named, no daily cap; listed in help and on the site. Decision record: `docs/decisions/009-odds-command.md`.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Odds for a match (Priority: P1)

Under a post about Arsenal v City, someone tags `@vaticeno odds`. The bot replies once, in that thread:
`Arsenal v Man City: City 6:5 (2.20) · Arsenal 2:1–9:4 (3.00–3.25) · Draw 5:2 (3.50)`.

**Why this priority**: the command itself; everything else extends it.

**Independent Test**: with the search stubbed to give two bookmakers' prices, one mention gets one reply with every
outcome in fractional and decimal odds and the count of bookmakers, no bookmaker name and no link.

**Acceptance Scenarios**:

1. **Given** a post about a priced event, **When** `@vaticeno odds` is tagged under it, **Then** one reply lists each
   outcome with the range of at least two bookmakers, in fractional odds with decimal beside it, and nothing else.
2. **Given** a recorded prediction in the thread, **When** `odds` is tagged, **Then** the event is the one its contract
   names.
3. **Given** only one bookmaker found, or none, **When** `odds` is tagged, **Then** the reply says no bookmaker prices
   it, and gives no number.
4. **Given** a whole conversation, read once, that names no event at all, **When** `odds` is tagged, **Then** the
   reply says which event to name — the one case of asking ("Infer, never interrogate": genuinely absent).

### User Story 2 - Odds for a race (Priority: P2)

Under a post about a race, `@vaticeno odds` gets the five shortest prices and one range for the rest:
`Golden Sixty 2:1–9:4 (3.00–3.25) · … · rest 12:1–50:1`.

**Independent Test**: twelve runners priced by two bookmakers give five named prices and one range, within one post.

A Hong Kong race on the Jockey Club's card for today or the next two days (Hong Kong dates) is priced from that
card, as the weekly race post is (owner 2026-12-25, "Erica Handicap": the bookmaker search found nothing while the
race post priced it): the card's horses go to the search, and one source is enough, the Jockey Club's pool, a
bookmaker or a published forecast, as the race post takes them. Each horse shows that one price as an exact fraction
with its decimal (`Ensued 17:2 (9.50)`), as on the poster. The event names the race by the same words, or by the
card's name with a sponsor in front ("Hong Kong Cup" for "The Longines Hong Kong Cup"), never by a word inside
another name. Past the card's post time it is never priced: "live" for 15 minutes, then "no odds". No prices from
the card falls through to the named search. The answer still counts only with a search behind it.

### User Story 3 - Found in help and on the site (Priority: P3)

`@vaticeno help` and the site's command table list `odds`.

**Independent Test**: the help reply and the front page both contain the command and fit their limits.

### Edge Cases

- Prices that disagree wildly between bookmakers show as a wide range.
- An event already finished: no bookmaker prices it → the "no prices" reply.
- An event under way (owner, 2026-11-21): no in-play odds, ever → "It's live now — I don't give in-play odds."
  The search says whether the event is upcoming, live or finished (instruction `odds.v6`).
- A card named without a fight means its main event (2026-11-28, Oliveira v Lopes under a UFC 335 poster).
- An answer counts only after a search (2026-12-25, "Erica Handicap": no search, the named search timed out, and
  "no odds" was posted). Proof of a search is the pages or queries the answer lists, nothing else (owner
  2026-12-26): over the month before, all 21 logged answers listed none, and 12 probe calls showed why — an answer
  in bare JSON comes back with no list even when it searched, while one that first writes what it found in plain
  sentences lists its searches (`odds.v7`, `race.v3`). So the answer writes its sentences, naming each bookmaker's
  price, then the JSON, and a price in the JSON that the sentences never state is dropped. An answer with no list, or
  one that cannot be read, is asked again: by the event's name when it named one, and told to search the web now. A second such
  answer gets "Couldn't check the bookmakers just now — tag me with odds again in a few minutes.", never "no odds"
  or prices from memory. "No event" after an answer that named one is not taken; twice "no event" is. An outage on
  the second call after a first with no search retries the mention; the first call's cost is recorded. Every answer
  is logged with its search facts. The input carries today's date, so the status is judged against it (`odds.v6`).
- An upcoming event with no prices on the first search is searched once more before "no prices", this time for
  the event by name with "odds": fights other bots priced came back empty (2026-11-21 Shoaib Yousaf v John
  Mitchell; 2026-11-28 Baisangur Susurkaev v Damian Pinas). Each lookup logs what it searched for.
- `odds` as the first word, or "what are the odds", is the command, numbers included ("odds pls", "odds for UFC
  310"); "odds are / is / say …" ("odds are BTC hits 100k") is a prediction for the model to read (review
  2026-11-21). If X cannot read the post replied to or quoted, the mention is retried, never answered. Anywhere
  else in a short post (six words or fewer) the word is the command too ("Spivac odds", owner 2026-11-24), unless it
  is an idiom ("against all odds", "beat the odds") or the post quotes a price ("Kabayel 1/16"): that is talk.
- `odds` is answered wherever its author typed @vaticeno (001 FR-008a, 2026-12-04), under the bot's own answer too.
- The search is down: no reply that run; the mention is retried, never answered twice (INIT_SPEC §6.7). An outage
  is never answered "no bookmaker prices it"; only an answer that came back, with a search behind it, and gave fewer than two prices is.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: `odds` is a command, matched like the others; one reply per mention, in its thread (constitution VI).
- **FR-002**: The event is inferred: the thread's recorded prediction first, else the post and the whole conversation
  (read once, as for predictions); asked only when nothing in it names one (US1 scenario 4).
- **FR-003**: One web search per command asks for the latest prices of each outcome in the main market (result,
  fight winner, race win) at three bookmakers when found, at least two; the answer is structured and validated; code keeps outcomes
  priced by at least two bookmakers and shows their range, shortest to longest (one price when they agree); a Hong
  Kong race on the Jockey Club's card is priced from that card, one source per horse (US2). Every
  lookup logs its prices and source sites (owner 2026-11-19: our odds differed from another answer's).
- **FR-004**: Each price is shown in classic fractional form, rounded to the nearest common price, with its decimal
  odds beside it to two places (`2:1 (3.00)`); the race's range is fractional only. No American odds.
- **FR-005**: A race (more than six outcomes) shows the five shortest prices and one range for the rest; the reply
  fits one post — names are shortened, then fewer runners named (fewer outcomes, the rest as one range, when a
  match shares a post: 005 FR-021a), never "no prices" for being too long.
- **FR-006**: The reply is the odds alone (no "about, from N bookmakers", owner 2026-11-19); it names no bookmaker,
  carries no link, never a tip or
  "bet now"; these odds appear nowhere else — not in a verdict or a wager page, and in the feed only on the event
  post's odds line (005 FR-021a, 2026-12-26). The weekly race post's own odds (005 FR-025) are unchanged.
- **FR-007**: No daily cap; every call's cost is recorded under its own operation, `odds`; existing per-author reply
  limits and STOP apply. The event post's lookups are feed costs (`feed_model`), under the feed's cap (005 FR-021a).
- **FR-008**: Nothing is stored but the cost row and the mention's answered id.
- **FR-009**: `odds` is listed in the help reply and in the front page's command table.

### Key Entities

- **Odds answer** (not stored): event name; outcomes, each with its bookmaker prices; the count of bookmakers.

## Success Criteria *(mandatory)*

- **SC-001**: Every `odds` mention gets exactly one reply.
- **SC-002**: No reply names a bookmaker, carries a link, or shows a price backed by fewer than two bookmakers,
  except a Hong Kong race on the Jockey Club's card, priced by one source (US2, constitution 2.14.0).
- **SC-003**: The cost per reply is measured in the first week: about 3 cents (2026-11-30, 15 lookups for $0.32;
  search counted one query per call until then, so it may be low; re-read after a week of per-query counts).

## Assumptions

- Bookmakers' own pages are not read by our code; the prices come from the search's answer (ADR 009).
- "Common prices" are the usual fractional ladder (1:100 … 1:16 … 1:1 … 5:2 … 100:1).
