// Gemini wrapper: JSON output validated by Zod, optional Google Search grounding, LLM_MODE live|record|replay.
// Returns each call's cost; callers record it (buffered until the claim exists — data-model "Cost rows").
import { GoogleGenAI } from '@google/genai';
import { z } from 'zod';
import type { Cost } from '../db/costs.js';
import { log } from '../log.js';
import { SEARCH_QUERY_USD, modelCostUsd } from './prices.js';
import type { ReplayStore } from './replay.js';

export type LlmMode = 'live' | 'record' | 'replay';
export type CallCost = Omit<Cost, 'claimId'>;

export class LlmUnavailable extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'LlmUnavailable';
  }
}

// The model answered, but not in the schema. Carries the cost of the (paid) call.
export class LlmSchemaError extends Error {
  constructor(
    message: string,
    readonly costs: CallCost[] = [],
  ) {
    super(message);
    this.name = 'LlmSchemaError';
  }
}

// Stored in place of a response that was not valid JSON, so replay reproduces the failure.
const INVALID_JSON = { invalid_json: true } as const;

type Usage = { input_tokens: number; output_tokens: number };

export type JsonCall<T> = {
  model: string;
  instructionVersion: string; // e.g. normalize.v1 — part of the replay key
  operation: CallCost['operation'];
  system: string;
  input: string;
  schema: z.ZodType<T>;
  // Replay key when the input holds content that replay never has (page text): e.g. url + sha256.
  replayIdentity?: unknown;
  // What to record instead of the raw answer (e.g. a quote replaced by its hash + quote_found).
  recordAs?: (raw: unknown) => unknown;
  // Schema for the recorded shape, when recordAs changes it.
  replaySchema?: z.ZodType<T>;
  // With Google Search as a tool; the JSON is then read from the answer text (search + schema mode is unmeasured).
  googleSearch?: boolean;
};

export type SearchResult = { queries: string[]; urls: string[] };

const TIMEOUT_MS = 60_000;

export function createLlmClient(options: {
  mode: LlmMode;
  apiKey?: string;
  store: ReplayStore;
  // The load runs' stub (spec 012); unset → the SDK's own host.
  baseUrl?: string;
}) {
  const { mode, store } = options;
  let ai: GoogleGenAI | undefined;
  const live = () => {
    if (!options.apiKey)
      throw new LlmUnavailable(`GEMINI_API_KEY is required for LLM_MODE=${mode}`);
    ai ??= new GoogleGenAI({
      apiKey: options.apiKey,
      httpOptions: {
        timeout: TIMEOUT_MS,
        ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
      },
    });
    return ai;
  };

  // `sources`: with googleSearch, the pages search really returned (grounding), not URLs the model wrote.
  async function generateJson<T>(
    call: JsonCall<T>,
  ): Promise<{ data: T; costs: CallCost[]; sources?: string[] }> {
    const identity = {
      model: call.model,
      instruction: call.instructionVersion,
      input: call.replayIdentity ?? call.input,
    };

    if (mode === 'replay') {
      const entry = await store.get('model', identity);
      if (entry.kind !== 'model')
        throw new LlmSchemaError('replay entry is not a model response');
      return {
        data: parseOutput(call.replaySchema ?? call.schema, entry.response, []),
        costs: [],
      };
    }

    let raw: unknown;
    let usage: Usage;
    let searchQueries = 0;
    let sources: string[] = [];
    try {
      const response = await live().models.generateContent({
        model: call.model,
        contents: call.input,
        config: call.googleSearch
          ? { systemInstruction: call.system, tools: [{ googleSearch: {} }] }
          : {
              systemInstruction: call.system,
              responseMimeType: 'application/json',
              responseJsonSchema: z.toJSONSchema(call.schema, { io: 'input' }),
            },
      });
      usage = usageOf(response.usageMetadata);
      const grounding = response.candidates?.[0]?.groundingMetadata;
      searchQueries = grounding?.webSearchQueries?.length ?? 0;
      sources = [
        ...new Set(
          (grounding?.groundingChunks ?? [])
            .map((chunk) => chunk.web?.uri)
            .filter((uri): uri is string => !!uri),
        ),
      ];
      try {
        raw = JSON.parse(
          call.googleSearch
            ? jsonInText(response.text ?? '')
            : (response.text ?? ''),
        );
      } catch {
        raw = INVALID_JSON;
      }
    } catch (error) {
      throw new LlmUnavailable(`model call failed: ${String(error)}`, {
        cause: error,
      });
    }

    // Record the raw answer, valid or not, so a replayed retry sees the same failure first.
    if (mode === 'record') {
      await store.put('model', identity, {
        kind: 'model',
        model: call.model,
        instruction_version: call.instructionVersion,
        response: call.recordAs ? call.recordAs(raw) : raw,
        usage,
      });
    }
    const costs = [modelCost(call.model, call.operation, usage)];
    if (searchQueries > 0)
      costs.push({
        provider: 'google_search',
        operation: 'search',
        units: searchQueries,
        usdCost: searchQueries * SEARCH_QUERY_USD,
      });
    return { data: parseOutput(call.schema, raw, costs), costs, sources };
  }

  // Grounded search: only the grounding metadata (queries + URLs) is used; the model's prose is ignored.
  async function groundedSearch(call: {
    model: string;
    instructionVersion: string;
    system: string;
    input: string;
  }): Promise<SearchResult & { costs: CallCost[] }> {
    const identity = {
      model: call.model,
      instruction: call.instructionVersion,
      input: call.input,
    };

    if (mode === 'replay') {
      const entry = await store.get('search', identity);
      if (entry.kind !== 'search')
        throw new LlmSchemaError('replay entry is not a search result');
      return { queries: entry.queries, urls: entry.urls, costs: [] };
    }

    let result: SearchResult;
    let usage: Usage;
    try {
      const response = await live().models.generateContent({
        model: call.model,
        contents: call.input,
        config: { systemInstruction: call.system, tools: [{ googleSearch: {} }] },
      });
      const grounding = response.candidates?.[0]?.groundingMetadata;
      const urls = (grounding?.groundingChunks ?? [])
        .map((chunk) => chunk.web?.uri)
        .filter((uri): uri is string => !!uri);
      result = {
        queries: grounding?.webSearchQueries ?? [],
        urls: [...new Set(urls)],
      };
      usage = usageOf(response.usageMetadata);
    } catch (error) {
      throw new LlmUnavailable(`search call failed: ${String(error)}`, {
        cause: error,
      });
    }

    if (mode === 'record') {
      await store.put('search', identity, {
        kind: 'search',
        model: call.model,
        ...result,
        usage,
      });
    }
    const costs: CallCost[] = [modelCost(call.model, 'search', usage)];
    if (result.queries.length > 0) {
      costs.push({
        provider: 'google_search',
        operation: 'search',
        units: result.queries.length,
        usdCost: result.queries.length * SEARCH_QUERY_USD,
      });
    }
    return { ...result, costs };
  }

  // A grounded answer: the same search tool, but we want the model's words, not its links (001 FR-033b).
  async function groundedAnswer(call: {
    model: string;
    instructionVersion: string;
    system: string;
    input: string;
  }): Promise<{
    text: string;
    urls: string[];
    sites: string[];
    queries: string[];
    searched: boolean; // proven: the answer lists the pages it read or the queries it ran (owner 2026-12-26)
    toolTokens: number; // tokens of search results fed back to the model; logged to tell a search from memory
    promptTokens: number;
    costs: CallCost[];
  }> {
    const identity = {
      model: call.model,
      instruction: call.instructionVersion,
      input: call.input,
    };
    if (mode === 'replay') {
      const entry = await store.get('search', identity);
      if (entry.kind !== 'search')
        throw new LlmSchemaError('replay entry is not a search result');
      return {
        text: '',
        urls: entry.urls,
        sites: [],
        queries: [],
        searched: entry.urls.length > 0,
        toolTokens: 0,
        promptTokens: 0,
        costs: [],
      };
    }
    let text: string;
    let urls: string[];
    let sites: string[]; // the sources' site names: the URLs are search redirects that hide them
    let queries: string[]; // what the model searched for: an answer with no prices is read against these
    let toolTokens: number;
    let promptTokens: number;
    let usage: Usage;
    try {
      const response = await live().models.generateContent({
        model: call.model,
        contents: call.input,
        config: { systemInstruction: call.system, tools: [{ googleSearch: {} }] },
      });
      const grounding = response.candidates?.[0]?.groundingMetadata;
      text = (response.text ?? '').trim();
      urls = [
        ...new Set(
          (grounding?.groundingChunks ?? [])
            .map((chunk) => chunk.web?.uri)
            .filter((uri): uri is string => !!uri),
        ),
      ];
      sites = [
        ...new Set(
          (grounding?.groundingChunks ?? [])
            .map((chunk) => chunk.web?.title)
            .filter((title): title is string => !!title),
        ),
      ];
      queries = grounding?.webSearchQueries ?? [];
      toolTokens = response.usageMetadata?.toolUsePromptTokenCount ?? 0;
      promptTokens = response.usageMetadata?.promptTokenCount ?? 0;
      usage = usageOf(response.usageMetadata);
    } catch (error) {
      throw new LlmUnavailable(`grounded answer failed: ${String(error)}`, {
        cause: error,
      });
    }
    // Only a listed page or query proves a search; an answer without one may be the model's memory (owner
    // 2026-12-26). Our odds and race prompts ask for sentences before the JSON, which brings the list back.
    const searched = urls.length > 0 || queries.length > 0;
    // HACK(gemini): OBSERVED 2026-12-26 (12 probe calls, specs/006-odds-command/spec.md): a JSON-only answer comes
    // back with no groundingMetadata even when it searched. Used for the bill alone, never as proof.
    // REVISIT: when JSON-only answers list their searches again.
    const ranUnlisted = searchRan({
      pages: urls.length,
      queries: queries.length,
      toolTokens,
      promptTokens,
      ownText: call.system + call.input,
    });
    const costs: CallCost[] = [modelCost(call.model, 'search', usage)];
    // Billed per query the model ran; a search that listed none is charged as one (UNRECONCILED: the real count).
    const searchUnits = queries.length || (ranUnlisted ? 1 : 0);
    if (searchUnits > 0) {
      costs.push({
        provider: 'google_search',
        operation: 'search',
        units: searchUnits,
        usdCost: searchUnits * SEARCH_QUERY_USD,
      });
    }
    return { text, urls, sites, queries, searched, toolTokens, promptTokens, costs };
  }

  return { mode, generateJson, groundedSearch, groundedAnswer };
}

export type LlmClient = ReturnType<typeof createLlmClient>;

// Search results add at least ~760 tokens (1.5k searched vs 741 unsearched, 2026-12-03); half that is the margin.
const SEARCH_MARGIN_TOKENS = 400;

// Our own text's tokens, overestimated for safety: 4 ASCII characters a token, any other character a token each.
function ownTokens(text: string): number {
  let ascii = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) < 128) ascii++;
  return ascii / 4 + (text.length - ascii);
}

// A search probably ran: it listed pages or queries, results came back as tool tokens, or the prompt outgrew our
// own text. For the bill only; the proof of a search is a listed page or query.
export function searchRan(facts: {
  pages: number;
  queries: number;
  toolTokens: number;
  promptTokens: number;
  ownText: string;
}): boolean {
  return (
    facts.pages > 0 ||
    facts.queries > 0 ||
    facts.toolTokens > 0 ||
    facts.promptTokens - ownTokens(facts.ownText) > SEARCH_MARGIN_TOKENS
  );
}

// The sentences an answer writes before its JSON (odds.v7, race.v3): what the search found, in the model's words.
export function sentencesOf(text: string): string {
  const start = text.indexOf('{');
  return start >= 0 ? text.slice(0, start) : text;
}

// A decimal price the sentences state, as a decimal ("7.50") or a fraction ("13/2" is 7.5); a price the model put
// in its JSON but never wrote in its sentences is not one the search found (owner 2026-12-26).
export function statesPrice(sentences: string, decimal: number): boolean {
  const said = [
    ...[...sentences.matchAll(/(\d+)\s*\/\s*(\d+)/g)].map(
      (m) => Number(m[1]) / Number(m[2]) + 1,
    ),
    ...[...sentences.replace(/\d+\s*\/\s*\d+/g, ' ').matchAll(/\d+(?:\.\d+)?/g)].map(
      (m) => Number(m[0]),
    ),
  ];
  return said.some((n) => Math.abs(n - decimal) < 0.011);
}

// The JSON object in a free-text answer (it may be wrapped in a code fence or a sentence).
export function jsonInText(text: string): string {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  return start >= 0 && end > start ? text.slice(start, end + 1) : text;
}

function parseOutput<T>(schema: z.ZodType<T>, raw: unknown, costs: CallCost[]): T {
  if (raw !== null && typeof raw === 'object' && 'invalid_json' in raw)
    throw new LlmSchemaError('model returned invalid JSON', costs);
  const parsed = schema.safeParse(raw);
  if (!parsed.success)
    throw new LlmSchemaError(
      `model output failed validation: ${z.prettifyError(parsed.error)}`,
      costs,
    );
  return parsed.data;
}

export function usageOf(
  meta:
    | {
        promptTokenCount?: number;
        toolUsePromptTokenCount?: number;
        candidatesTokenCount?: number;
        thoughtsTokenCount?: number;
      }
    | undefined,
): Usage {
  return {
    // Search results fed back to the model are input too; the SDK counts them outside promptTokenCount.
    input_tokens:
      (meta?.promptTokenCount ?? 0) + (meta?.toolUsePromptTokenCount ?? 0),
    // Thinking tokens are billed as output.
    output_tokens:
      (meta?.candidatesTokenCount ?? 0) + (meta?.thoughtsTokenCount ?? 0),
  };
}

export function modelCost(
  model: string,
  operation: CallCost['operation'],
  usage: Usage,
): CallCost {
  const usd = modelCostUsd(model, usage.input_tokens, usage.output_tokens);
  if (usd === undefined)
    log('warn', 'no price for model; cost recorded as 0', {
      event: 'llm.price_unknown',
      model,
    });
  return { provider: 'gemini', operation, units: 1, usdCost: usd ?? 0 };
}
