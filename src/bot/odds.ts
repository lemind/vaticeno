// The odds lookup (spec 006, ADR 009): one grounded call names the event and gives each outcome's price at several
// bookmakers; code keeps outcomes two bookmakers price and averages them. An outage is thrown, never answered.
// An answer counts only after a search: a status or prices from the model's memory are never replied (T620).
import { z } from 'zod';
import { type CallCost, LlmUnavailable, jsonInText } from '../llm/client.js';
import { loadInstruction } from '../llm/instructions.js';
import { log } from '../log.js';
import { averaged, oddsText } from './odds-format.js';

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
};

export type OddsInput = {
  prediction: string | null;
  conversation: string[];
  request: string;
  today: string; // YYYY-MM-DD, UTC: the status is judged against it (odds.v6)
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
): Promise<OddsLookup> {
  const first = await askOnce(deps, input);
  // HACK(gemini): OBSERVED 2026-11-21/28 — upcoming fights (Yousaf v Mitchell, Dubois v Parker, Susurkaev v Pinas)
  // came back with no prices that other bots found; the second search names the event. See specs/006-odds-command/spec.md.
  // REVISIT: if no-price answers stay as frequent with the named search.
  if (first.usable && !(first.lookup.outcome === 'no_prices' && first.upcoming))
    return first.lookup;
  let second: Asked;
  try {
    second = await askOnce(deps, {
      ...input,
      searchFor: first.event ? `${first.event} odds` : null,
      again: !first.usable, // no search behind the first, or unreadable: told to search now
    });
  } catch (error) {
    if (!(error instanceof LlmUnavailable)) throw error;
    if (first.usable) return first.lookup; // a real first answer stands, its cost kept
    throw new OddsUnavailable(String(error), first.lookup.costs);
  }
  const costs = [...first.lookup.costs, ...second.lookup.costs];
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

async function askOnce(
  deps: OddsDeps,
  input: OddsInput & { searchFor?: string | null; again?: boolean },
): Promise<Asked> {
  const answer = await deps.llm.groundedAnswer({
    model: deps.answerModel,
    instructionVersion: 'odds.v6',
    system: loadInstruction('odds.v6'),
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
  const outcomes = parsed.data.outcomes.filter((o) => o !== null);
  // Every price the search gave and the sites it read: why our odds differ from someone else's is answered here.
  log('info', 'odds looked up', {
    event: 'odds.lookup',
    match: parsed.data.event,
    status: parsed.data.status,
    outcomes: outcomes.map((o) => ({ name: o.name, prices: o.prices })),
    sources: answer.sites ?? [],
    ...searchFacts,
  });
  const event = parsed.data.event || undefined;
  if (parsed.data.status === 'live') return asked('live', { event });
  if (parsed.data.status === 'finished') return asked('no_prices', { event });
  const text = searched ? oddsText(parsed.data.event, averaged(outcomes)) : null;
  return text
    ? {
        lookup: { outcome: 'odds', text, costs },
        usable: true,
        noEvent: false,
        upcoming: true,
        event,
      }
    : asked('no_prices', { upcoming: true, event });
}
