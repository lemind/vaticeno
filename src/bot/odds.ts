// The odds lookup (spec 006, ADR 009): one grounded call names the event and gives each outcome's price at several
// bookmakers; code keeps outcomes two bookmakers price and averages them. An outage is thrown, never answered.
// An answer counts only after a search: a status or prices from the model's memory are never replied (T620).
import { z } from 'zod';
import { type CallCost, LlmUnavailable } from '../llm/client.js';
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
  // `live`: it has started, and in-play odds are never given (owner 2026-11-21).
  outcome: 'odds' | 'no_prices' | 'no_event' | 'live';
  text: string | null;
  costs: CallCost[]; // recorded as `odds` (FR-007)
};

export async function lookUpOdds(
  deps: OddsDeps,
  input: { prediction: string | null; conversation: string[]; request: string },
): Promise<OddsLookup> {
  const first = await askOnce(deps, input);
  // HACK(gemini): OBSERVED 2026-11-21/28 — upcoming fights (Yousaf v Mitchell, Dubois v Parker, Susurkaev v Pinas)
  // came back with no prices that other bots found; the second search names the event. See specs/006-odds-command/spec.md.
  // REVISIT: if no-price answers stay as frequent with the named search.
  // An answer with no search behind it, or none we can read, is asked again too (live 2026-12-25, "Erica Handicap").
  if (first.usable && (first.lookup.outcome !== 'no_prices' || !first.upcoming))
    return first.lookup;
  let second;
  try {
    const searchFor = first.event ? `${first.event} odds` : null;
    second = await askOnce(deps, { ...input, searchFor });
  } catch (error) {
    // A real first answer stands, and its cost is kept, rather than both being lost to a retry.
    if (error instanceof LlmUnavailable && first.usable) return first.lookup;
    throw error;
  }
  // A searched first answer stands over an unsearched second; twice no search retries next run (INIT_SPEC §6.7).
  if (!second.usable) {
    if (first.usable) return first.lookup;
    throw new LlmUnavailable('odds: no search behind the answer, twice');
  }
  return {
    ...second.lookup,
    costs: [...first.lookup.costs, ...second.lookup.costs],
  };
}

// LlmUnavailable propagates: the mention is retried next run, never answered "no prices" (INIT_SPEC §6.7).
async function askOnce(
  deps: OddsDeps,
  input: {
    prediction: string | null;
    conversation: string[];
    request: string;
    searchFor?: string | null;
  },
): Promise<{
  lookup: OddsLookup;
  upcoming: boolean;
  event?: string;
  usable: boolean; // read, and searched, unless it names no event, which needs no search
}> {
  const answer = await deps.llm.groundedAnswer({
    model: deps.answerModel,
    instructionVersion: 'odds.v5',
    system: loadInstruction('odds.v5'),
    input: JSON.stringify(input),
  });
  const costs = answer.costs.map((cost) => ({
    ...cost,
    operation: 'odds' as const,
  }));
  const start = answer.text.indexOf('{');
  const end = answer.text.lastIndexOf('}');
  let raw: unknown = null;
  try {
    raw = start >= 0 ? JSON.parse(answer.text.slice(start, end + 1)) : null;
  } catch {
    raw = null; // a malformed answer is "no prices", as one with no prices is
  }
  const parsed = Answer.safeParse(raw);
  const none = (
    outcome: OddsLookup['outcome'],
    upcoming = false,
    event?: string,
  ) => ({
    lookup: { outcome, text: null, costs },
    upcoming,
    event,
    usable: answer.searched,
  });
  const searchFacts = {
    searched: answer.searched,
    tool_tokens: answer.toolTokens ?? 0,
    prompt_tokens: answer.promptTokens ?? 0,
    pages: answer.urls.length,
    queries: answer.queries ?? [],
  };
  if (!parsed.success) {
    // Logged too: an unreadable answer had left no trace (live 2026-12-25).
    log('warn', 'odds answer unreadable', {
      event: 'odds.unreadable',
      ...searchFacts,
      answer_chars: answer.text.length,
    });
    return { ...none('no_prices'), usable: false };
  }
  if (!parsed.data.found) return { ...none('no_event'), usable: true };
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
  if (!answer.searched) return none('no_prices', true, parsed.data.event);
  if (parsed.data.status === 'live') return none('live');
  if (parsed.data.status === 'finished') return none('no_prices');
  const text = oddsText(parsed.data.event, averaged(outcomes));
  return text
    ? { lookup: { outcome: 'odds', text, costs }, upcoming: true, usable: true }
    : none('no_prices', true, parsed.data.event);
}
