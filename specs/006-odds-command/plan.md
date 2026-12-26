# Implementation Plan: `@vaticeno odds`

**Branch**: `odds-command` | **Date**: 2026-11-19 | **Spec**: `specs/006-odds-command/spec.md` | **ADR**: `docs/decisions/009-odds-command.md`

## Summary

A new bot command. The mention path already matches commands and replies once; `odds` adds one grounded model call
that returns bookmaker prices as JSON, code that takes their range and rounds it, and a reply template. The race shape reuses
the weekly race post's top-five-and-range code.

## Constitution check

| Principle | How it holds |
|---|---|
| II Checkable by construction | odds touch no verdict, contract or wager; the model's answer is validated by Zod and filtered by code (two bookmakers per outcome; a Hong Kong race on the card, one source per horse, constitution 2.14.0) |
| IV Opt-out | STOP applies as to any reply |
| V IDs, not text | nothing stored but the cost row and the answered mention id |
| VI Platform policy | **amended (2.11.0)**: odds only in a reply to the `odds` command, no bookmaker named, no link, never in the feed — the weekly race post's odds (005 FR-025) stay allowed; replies only where mentioned |
| VII Simplicity | no new table, no dependency, no new runtime |

## Design

- `src/bot/commands.ts`: `odds` joins `Command` and `ANY_WORDS`: matched as the first word with no number after it
  (the existing first-word path), plus the phrase "what are the odds". Not anywhere in a post, unlike `wager`.
- `src/bot/mentions.ts` `runCommand`: the event from the thread's claim (then no posts are read), else the post, the
  post it quotes and the whole conversation (`contextAround`).
- `src/bot/odds.ts` (new): `lookUpOdds(deps, input)` — one `groundedAnswer` with
  instruction `odds.v1`. Its answer is text: the JSON is cut out and `safeParse`d against `{ event, outcomes: [{ name,
  prices: number[] }] }` (decimal prices), as `src/content/race-run.ts` does. A parse or schema failure was "no prices" until T620: now it is asked again;
  an outage (`LlmUnavailable`) is thrown, so the mention is retried and never answered with a guess.
  Keep outcomes with ≥2 prices; show their range (fractional, decimals beside); log the prices and source sites
  (`groundedAnswer` returns the sources' site names, since its URLs are search redirects). Instruction `odds.v2`:
  the main market and the latest prices only. `odds.v5`: always search, a card means its main event. Now `odds.v6`
  (T620): the input carries `today`, and `again` when an earlier answer had no search behind it; an answer counts
  only after a search (`searched` from `groundedAnswer`: pages, queries, tool tokens or prompt tokens over our own
  text), twice none → the honest "couldn't check" reply. "No prices" for an upcoming event → one second search that names it
  (`searchFor: "<event> odds"`); each lookup logs its queries and pages read (T615-T616). T620b: a first answer
  with no prices, or none behind a search, whose event (not "A v B") names a race on the Jockey Club's cards of
  today and the next two days, Hong Kong dates (`findRace`/`namesRace` in `src/feeds/hkjc.ts`: the same words, or
  the card's name with a sponsor in front; the reader the race post uses, cached 30 minutes, live mode only), is
  priced with the race post's `askRacePrices` (race.v2), one price per horse as an exact fraction, logged as
  `odds.race` with its sources. Past the card's post time it is never priced: "live" for 15 minutes, then "no
  odds". No prices, or none behind a search, falls through to the named search; an outage after a searched first
  answer leaves that answer standing.
- `src/bot/odds-format.ts` (new, pure): decimal → nearest price on the common fractional ladder (its own ladder, not
  race-post's `oddsText`, which keeps prices like 27:10), plus the decimal to two places; the reply text; the race
  shape (five shortest + a range, both ends on the ladder), with its own `TOP = 5`; names are shortened, then a race names fewer runners, until the reply fits.
- `src/llm/instructions/odds.v1.md` (new): asks for prices at two or more bookmakers, decimal, JSON only.
- `src/bot/mentions.ts`: `runCommand` routes `odds`.
- `src/replies/templates.ts`: help line `• odds → about what bookmakers give`; the "no prices" and "name the event"
  replies.
- `src/web/home-page.ts`: a row in the command table.
- Costs: `odds` joins `COST_OPERATIONS` (migration `0029_odds_cost`: the `cost_events_operation_check` constraint,
  reversible); `src/bot/odds.ts` records the grounded call's rows under `odds`. `groundedAnswer` charges one
  search per query the model ran, none when it ran none (T618).

## Tests

- Unit: fractional rounding ladder and the decimal beside it; the range and the two-bookmaker rule; the race shape;
  every reply fits a post and carries no link or bookmaker name; command matching (`odds`, `odds pls`, "odds are BTC hits 100k" is not).
- Integration: one mention → one reply; the search down → no reply, retried, never twice.
