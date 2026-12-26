// The odds lookup (spec 006, ADR 009): one grounded call names the event and gives each outcome's price at several
// bookmakers; code keeps outcomes two bookmakers price and averages them. A Hong Kong race on the Jockey Club's card
// is priced from that card, one source (T620b). An outage is thrown, never answered.
// An answer counts only after a search: a status or prices from the model's memory are never replied (T620).
import { z } from 'zod';
import {
  askRacePrices,
  findRace,
  oddsRatio,
  type CardRace,
  type HtmlReader,
} from '../feeds/hkjc.js';
import {
  type CallCost,
  LlmSchemaError,
  LlmUnavailable,
  jsonInText,
  sentencesOf,
  statesPrice,
} from '../llm/client.js';
import { loadInstruction } from '../llm/instructions.js';
import { log } from '../log.js';
import { averaged, oddsText, type OddsLine } from './odds-format.js';

// Lenient on purpose: one odd row (a price as "2.5", a null, a long name) is dropped, never the whole answer.
const Answer = z.union([
  z.object({ found: z.literal(false) }),
  z.object({
    found: z.literal(true),
    event: z.string().catch(''),
    status: z.enum(['upcoming', 'live', 'finished']).catch('upcoming'),
    outcomes: z.array(
      z
        .object({
          name: z.string(),
          prices: z.array(z.coerce.number().catch(Number.NaN)),
        })
        .nullable()
        .catch(null),
    ),
  }),
]);

export type OddsDeps = {
  answerModel: string;
  readHtml?: HtmlReader; // the Jockey Club's race cards; absent, a race is looked up like any event
  llm: {
    groundedAnswer: (call: {
      model: string;
      instructionVersion: string;
      system: string;
      input: string;
    }) => Promise<{
      text: string;
      urls: string[];
      sites?: string[];
      queries?: string[];
      searched: boolean;
      toolTokens?: number;
      promptTokens?: number;
      costs: CallCost[];
    }>;
  };
};

export type OddsLookup = {
  // `odds`: the reply; `no_prices`: an answer came back without two bookmakers; `no_event`: nothing named one;
  // `live`: it has started, and in-play odds are never given (owner 2026-11-21); `unchecked`: twice no search (T620).
  outcome: 'odds' | 'no_prices' | 'no_event' | 'live' | 'unchecked';
  text: string | null;
  costs: CallCost[]; // recorded as `odds` (FR-007)
  // With `odds`: the event priced and its prices, for a post that checks the event and writes them in its own room
  // (005 FR-021a). `exact`: one source, a Hong Kong race's card.
  priced?: { event: string; lines: OddsLine[]; exact: boolean };
};

export type OddsInput = {
  prediction: string | null;
  conversation: string[];
  request: string;
  today: string; // YYYY-MM-DD, UTC: the status is judged against it (odds.v7)
};

// The second call was down after the first was spent: the caller records these costs, then the mention is retried.
export class OddsUnavailable extends LlmUnavailable {
  constructor(
    message: string,
    readonly costs: CallCost[],
  ) {
    super(message);
  }
}

type Asked = {
  lookup: OddsLookup;
  usable: boolean; // read, with a search behind it
  noEvent: boolean; // it read the conversation as naming no event
  upcoming: boolean;
  event?: string;
};

export async function lookUpOdds(
  deps: OddsDeps,
  input: OddsInput,
  now: Date = new Date(),
): Promise<OddsLookup> {
  const first = await askOnce(deps, input);
  // HACK(gemini): OBSERVED 2026-11-21/28 — upcoming fights (Yousaf v Mitchell, Dubois v Parker, Susurkaev v Pinas)
  // came back with no prices that other bots found; the second search names the event. See specs/006-odds-command/spec.md.
  // REVISIT: if no-price answers stay as frequent with the named search.
  if (first.usable && !(first.lookup.outcome === 'no_prices' && first.upcoming))
    return first.lookup;
  let spent = first.lookup.costs;
  // HACK(gemini): OBSERVED 2026-12-25 — search found no bookmaker for the Erica Handicap; the Jockey Club card and
  // race.v3 did. See specs/006-odds-command/spec.md US2. REVISIT: if the named search starts finding Hong Kong races.
  const card = await raceOnCard(deps, first.event, now);
  if (card) {
    const started = card.start !== null && now.getTime() >= Date.parse(card.start);
    if (started) {
      // The card's post time, never the model's memory, says it is off: no in-play odds (owner 2026-11-21).
      const running = now.getTime() < Date.parse(card.start!) + RACE_RUNNING_MS;
      return running
        ? { outcome: 'live', text: null, costs: spent }
        : { outcome: 'no_prices', text: null, costs: spent };
    }
    try {
      const race = await priceCard(deps, card);
      spent = [...spent, ...race.costs];
      if (race.outcome === 'odds') return { ...race, costs: spent };
    } catch (error) {
      if (error instanceof LlmSchemaError)
        spent = [
          ...spent,
          ...error.costs.map((c) => ({ ...c, operation: 'odds' as const })),
        ];
      else if (!(error instanceof LlmUnavailable)) throw error;
      else if (first.usable) return { ...first.lookup, costs: spent };
      else throw new OddsUnavailable(String(error), spent);
    }
    // No prices on the card's search: the named bookmaker search still runs.
  }
  let second: Asked;
  try {
    second = await askOnce(deps, {
      ...input,
      searchFor: first.event ? `${first.event} odds` : null,
      again: !first.usable, // no search behind the first, or unreadable: told to search now
    });
  } catch (error) {
    if (!(error instanceof LlmUnavailable)) throw error;
    if (first.usable) return { ...first.lookup, costs: spent }; // a real first answer stands, its cost kept
    throw new OddsUnavailable(String(error), spent);
  }
  const costs = [...spent, ...second.lookup.costs];
  // "No event" after an answer that named one is not a reading of the conversation (live 2026-12-25).
  if (second.usable && !(second.noEvent && first.event))
    return { ...second.lookup, costs };
  if (first.usable) return { ...first.lookup, costs };
  // Both read the conversation as naming no event: that needs no search.
  if (first.noEvent && second.noEvent)
    return { outcome: 'no_event', text: null, costs };
  // Twice no search, or unreadable: an honest reply, never "no odds" or prices from memory, never a stuck queue.
  return { outcome: 'unchecked', text: null, costs };
}

const DAY_MS = 86_400_000;
const HK_UTC_OFFSET_MS = 8 * 3_600_000;
const RACE_RUNNING_MS = 15 * 60_000; // past the post time a race is "live" this long, then over

// The race on the Hong Kong cards of today and the next two days (Hong Kong dates) that the event names; a match
// between two sides never is one.
async function raceOnCard(
  deps: OddsDeps,
  event: string | undefined,
  now: Date,
): Promise<CardRace | null> {
  if (!deps.readHtml || !event || /\bv(s|\.)?\b/i.test(event)) return null;
  const hkNow = now.getTime() + HK_UTC_OFFSET_MS;
  const days = [0, 1, 2].map((n) =>
    new Date(hkNow + n * DAY_MS).toISOString().slice(0, 10),
  );
  return findRace(deps.readHtml, days, event);
}

// The card's horses priced the race post's way (race.v3): one source, the Jockey Club's pool, a bookmaker or a
// published forecast, as the race post takes them.
async function priceCard(deps: OddsDeps, card: CardRace): Promise<OddsLookup> {
  const { answer, runners } = await askRacePrices(deps.llm, deps.answerModel, card);
  const costs = answer.costs.map((cost) => ({
    ...cost,
    operation: 'odds' as const,
  }));
  log('info', 'odds looked up on the race card', {
    event: 'odds.race',
    race: card.name,
    date: card.date,
    runners,
    sources: answer.sites ?? [],
    searched: answer.searched,
    pages: answer.urls.length,
    queries: answer.queries ?? [],
    tool_tokens: answer.toolTokens ?? 0,
    prompt_tokens: answer.promptTokens ?? 0,
  });
  // No search behind it: never prices from memory (T620); the named search follows.
  if (!answer.searched) return { outcome: 'unchecked', text: null, costs };
  const lines = runners
    .flatMap((r) => {
      const ratio = oddsRatio(r.odds);
      return ratio === null
        ? []
        : [{ name: r.horse, decimal: 1 + ratio, low: 1 + ratio, high: 1 + ratio }];
    })
    .sort((a, b) => a.decimal - b.decimal);
  const text = oddsText(card.name, lines, true);
  return text
    ? {
        outcome: 'odds',
        text,
        costs,
        priced: { event: card.name, lines, exact: true },
      }
    : { outcome: 'no_prices', text: null, costs };
}

async function askOnce(
  deps: OddsDeps,
  input: OddsInput & { searchFor?: string | null; again?: boolean },
): Promise<Asked> {
  const answer = await deps.llm.groundedAnswer({
    model: deps.answerModel,
    instructionVersion: 'odds.v7',
    system: loadInstruction('odds.v7'),
    input: JSON.stringify(input),
  });
  const costs = answer.costs.map((cost) => ({
    ...cost,
    operation: 'odds' as const,
  }));
  let raw: unknown = null;
  try {
    raw = JSON.parse(jsonInText(answer.text));
  } catch {
    raw = null; // unreadable: asked again, never taken for "no prices" (T620)
  }
  const parsed = Answer.safeParse(raw);
  const searched = answer.searched;
  const searchFacts = {
    searched,
    tool_tokens: answer.toolTokens ?? 0,
    prompt_tokens: answer.promptTokens ?? 0,
    pages: answer.urls.length,
    queries: answer.queries ?? [],
  };
  const asked = (
    outcome: OddsLookup['outcome'],
    extra: Partial<Asked> = {},
  ): Asked => ({
    lookup: { outcome, text: null, costs },
    usable: searched,
    noEvent: false,
    upcoming: false,
    ...extra,
  });
  if (!parsed.success) {
    log('warn', 'odds answer unreadable', {
      event: 'odds.unreadable',
      ...searchFacts,
      answer_chars: answer.text.length,
    });
    return asked('no_prices', { usable: false });
  }
  if (!parsed.data.found) {
    log('info', 'odds looked up', {
      event: 'odds.lookup',
      found: false,
      ...searchFacts,
    });
    return asked('no_event', { noEvent: true });
  }
  // A price counts only if the answer's own sentences state it: the JSON alone may be memory (owner 2026-12-26).
  const said = sentencesOf(answer.text);
  const given = parsed.data.outcomes.filter((o) => o !== null);
  const outcomes = given.map((o) => ({
    name: o.name,
    prices: o.prices.filter((p) => statesPrice(said, p)),
  }));
  const unstated =
    given.reduce((n, o) => n + o.prices.length, 0) -
    outcomes.reduce((n, o) => n + o.prices.length, 0);
  // Every price the search gave and the sites it read: why our odds differ from someone else's is answered here.
  log('info', 'odds looked up', {
    event: 'odds.lookup',
    match: parsed.data.event,
    status: parsed.data.status,
    outcomes: outcomes.map((o) => ({ name: o.name, prices: o.prices })),
    unstated, // prices in the JSON its sentences never gave: dropped
    sources: answer.sites ?? [],
    ...searchFacts,
  });
  const event = parsed.data.event || undefined;
  if (parsed.data.status === 'live') return asked('live', { event });
  if (parsed.data.status === 'finished') return asked('no_prices', { event });
  const lines = averaged(outcomes);
  const text = searched ? oddsText(parsed.data.event, lines) : null;
  return text
    ? {
        lookup: {
          outcome: 'odds',
          text,
          costs,
          priced: { event: parsed.data.event, lines, exact: false },
        },
        usable: true,
        noEvent: false,
        upcoming: true,
        event,
      }
    : asked('no_prices', { upcoming: true, event });
}
