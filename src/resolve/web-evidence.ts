// Non-price claims: search → fetch → judge each page → trust → gates (research R4). Page text and quotes
// live only in memory for this run; what survives is the evidence row (link, hash, answer, gates).
import { SCHEDULED_EVENT_KINDS } from '../contract/schema.js';
import type { Contract } from '../contract/schema.js';
import {
  type CallCost,
  type LlmClient,
  LlmSchemaError,
  LlmUnavailable,
} from '../llm/client.js';
import { JUDGE_VERSION, judgePage, searchSources } from '../llm/judges.js';
import { log } from '../log.js';
import { type PageFetcher, SourceUnavailable } from './fetch.js';
import { settles } from './decide.js';
import { type EvidenceDraft, type Gates, runGates } from './gates.js';
import { selfConsistent } from './consistency.js';
import { type GroupFacts, independenceOf } from './groups.js';
import { contractEventKey, type EventIdentity, matchEvent } from './relevance.js';
import { capTrust, hostOf, registrableDomain } from './trust.js';

const LADDER = [1, 3, 5, 7, 9]; // new pages read per step; a step only while the claim would wait (004 FR-017)
const CROSS_CHECK_STEPS = 3; // a primary result stops looking for a second site after this step (official-only events)
const MAX_SEARCHES = 4; // search passes per run, each run only when the ladder has no link left to read
const MAX_DOCUMENTS = 2; // the issuer's linked reports per run, read before the next search result (009 FR-902)
const TRUST_ORDER = { primary: 0, established: 1, weak: 2 } as const;

export type WebDeps = {
  llm: LlmClient;
  fetchPage: PageFetcher;
  judgeModelA: string;
  judgeModelB: string;
  judgeVersion?: string;
};

export type GatheredItem = {
  draft: EvidenceDraft;
  gates: Gates;
  passed: boolean;
  value: number | null; // price feed answers only
  eventIdentity?: EventIdentity | null; // what the page said it was about (004 FR-011)
  sourceName: string;
  trustReason: string | null;
  resultSummary?: string | null;
  contentSha256: string | null;
  searchQuery: string | null;
  modelId: string | null;
  instructionVersion: string | null;
  pageText: string; // in memory only, for the arbiter in this same run; never stored
};

export async function gatherWebEvidence(
  deps: WebDeps,
  contract: Contract,
  window: { lockAt: Date; deadlineAt: Date },
  now: Date,
  knownSources: readonly string[],
  costs: CallCost[], // filled as calls are paid, so an outage part-way still records its spend
): Promise<GatheredItem[]> {
  // A ladder (004 FR-017): the contract's own record first, then 3, 5, 7 and 9 more pages, a step only while
  // the pages read so far would leave the claim waiting. Searches run as pages are needed, at most MAX_SEARCHES.
  const queue = [contract.source.locator]; // links not yet read, in the order found
  const tried = new Set<string>(); // every link taken from the queue, so a search repeating it adds nothing
  const queries: string[] = [];
  let searches = 0;
  let searchFound = 0; // links the searches returned, to tell "nothing found" from "nothing read"
  let searchFailed = false;
  const issuerSite = siteOf(contract.source.locator);
  const documents = new Set<string>(); // queued from the issuer's own pages; their final URL must stay on its site
  let documentsLeft = MAX_DOCUMENTS;
  const judged: Array<Omit<GatheredItem, 'gates' | 'passed'>> = [];
  const eventKey = contractEventKey(contract);
  let transientFailures = 0; // timeouts, 429, 5xx: the page may answer next time
  let unreadable = 0; // any page that could not be fetched or judged
  const seen = new Set<string>(); // search redirect links often land on the same page: judge it once
  const knownStart = contract.event_start_at
    ? new Date(contract.event_start_at)
    : undefined;
  const gateWindow = {
    ...window,
    absenceIsMeaningful: contract.source.absence_is_meaningful,
    startTimeCounts: SCHEDULED_EVENT_KINDS.includes(contract.source.kind),
    knownStart,
  };
  const searchQuery = () => queries.join(' | ').slice(0, 500) || null;

  // More links when the queue is empty. The first time, both independent passes (judge models A and B, as
  // always), their links interleaved; later passes alternate the models. A failed search stops the ladder and
  // keeps what was read: an outage only if nothing settled (constitution III).
  async function searchMore(): Promise<boolean> {
    if (searches >= MAX_SEARCHES || searchFailed) return false;
    const passes = searches === 0 ? [1, 2] : [searches + 1];
    const lists: string[][] = [];
    try {
      for (const pass of passes) {
        searches = pass;
        const found = await searchSources(
          deps.llm,
          pass % 2 === 1 ? deps.judgeModelA : deps.judgeModelB,
          contract,
          window,
          pass,
          knownSources,
        );
        costs.push(...found.costs);
        queries.push(...found.queries.filter((q) => !queries.includes(q)));
        searchFound += found.urls.length;
        lists.push(found.urls);
      }
    } catch (error) {
      // Nothing read and nothing found yet: an outage, as before the ladder.
      if (
        !(error instanceof LlmUnavailable) ||
        (judged.length === 0 && lists.length === 0)
      )
        throw error;
      searchFailed = true;
      log('warn', 'search failed part-way; keeping what was found', {
        event: 'evidence.search_failed',
        searches,
        error: String(error),
      });
    }
    // The passes' links interleaved, so each model's first results are read first.
    for (let i = 0; i < Math.max(0, ...lists.map((l) => l.length)); i++)
      for (const list of lists) {
        const url = list[i];
        if (url !== undefined && !tried.has(url) && !queue.includes(url))
          queue.push(url);
      }
    return true;
  }

  // Fetch and judge one link. True when it added a page not judged before in this run.
  async function readPage(url: string): Promise<boolean> {
    let page;
    try {
      page = await deps.fetchPage(url, now); // a cached copy only from this run (spec 012 R6)
    } catch (error) {
      if (!(error instanceof SourceUnavailable)) throw error; // replay misses and bugs fail loudly
      if (error.transient) transientFailures++;
      unreadable++;
      log('warn', 'source page unavailable', {
        event: 'evidence.fetch_failed',
        url,
        transient: error.transient,
        error: String(error),
      });
      return false;
    }
    if (seen.has(page.url)) return false;
    seen.add(page.url);
    // A linked report that redirected off the issuer's site is not the issuer's report (009 review H2).
    if (documents.has(url) && siteOf(page.url) !== issuerSite) {
      log('warn', 'linked document left the issuer site', {
        event: 'evidence.document_offsite',
        url,
        final: page.url,
      });
      return false;
    }
    try {
      const { judgement, costs: judgeCosts } = await judgePage(
        deps.llm,
        deps.judgeModelA,
        contract,
        window,
        page,
        deps.judgeVersion,
      );
      costs.push(...judgeCosts);
      const host = hostOf(page.url);
      judged.push({
        draft: {
          sourceKind: 'web',
          basis: judgement.basis,
          trustLevel: capTrust(judgement.source_trust, page.url, contract),
          says: judgement.says,
          eventDate: judgement.event_date,
          eventStart: judgement.event_start ?? null,
          url: page.url,
          retrievedAt: page.retrievedAt,
          quoteFound: judgement.quoteFound,
          isFinalResult: judgement.is_final_result,
          originalSource: judgement.original_source,
          simhash: page.simhash,
          eventMatch: matchEvent(eventKey, judgement.event_identity ?? null),
          selfConsistent: selfConsistent(
            contract,
            judgement.says,
            judgement.observed_result ?? null,
            matchEvent(eventKey, judgement.event_identity ?? null),
          ),
        },
        value: null,
        eventIdentity: judgement.event_identity ?? null,
        sourceName: host ? registrableDomain(host) : page.url,
        trustReason: judgement.trust_reason,
        resultSummary: judgement.result ?? null,
        contentSha256: page.sha256,
        searchQuery: searchQuery(),
        modelId: deps.judgeModelA,
        instructionVersion: deps.judgeVersion ?? JUDGE_VERSION,
        pageText: page.text,
      });
      // The issuer's page had no answer: read the reports it links on its own site next (009 FR-902).
      if (
        judgement.says !== 'hit' &&
        judgement.says !== 'miss' &&
        issuerSite &&
        siteOf(page.url) === issuerSite
      )
        for (const link of page.documents)
          if (documentsLeft > 0 && !tried.has(link) && !queue.includes(link)) {
            queue.unshift(link);
            documents.add(link);
            documentsLeft--;
          }
      return true;
    } catch (error) {
      if (!(error instanceof LlmSchemaError)) throw error;
      costs.push(...error.costs);
      unreadable++;
      log('warn', 'judge answer unusable; page skipped', {
        event: 'evidence.judge_malformed',
        url: page.url,
      });
      return false;
    }
  }

  const steps: number[] = []; // pages read per step, logged once per run
  let decides = false;
  for (const [step, size] of LADDER.entries()) {
    let read = 0;
    while (read < size) {
      const url = queue.shift();
      if (url === undefined) {
        if (await searchMore()) continue;
        break;
      }
      tried.add(url);
      if (await readPage(url)) read++;
    }
    steps.push(read);
    const state = ladderState(judged, gateWindow);
    // Two independent sites, or a primary result with no second site after the cross-check steps.
    decides =
      state === 'enough' ||
      (state === 'primary_alone' && step + 1 >= CROSS_CHECK_STEPS);
    if (
      decides ||
      (queue.length === 0 && (searches >= MAX_SEARCHES || searchFailed))
    )
      break;
  }
  log('info', 'sources read on the ladder', {
    event: 'evidence.ladder',
    steps,
    searches,
    decides,
  });

  // Each page on its own merits first (004 FR-005); which of them speaks for its source comes after.
  const gated: GatheredItem[] = judged.map((item) => ({
    ...item,
    ...runGates(item.draft, gateWindow),
  }));
  const items: GatheredItem[] = groupPassed(gated);

  // Never "nothing found" when we did not really look (constitution III): a timeout that might have held
  // the answer, or not a single page read although there were pages to read, is an outage.
  const settled = items.some((item) =>
    settles({
      ...item.draft,
      passed: item.passed,
      quoteFound: item.gates.quote_found,
    }),
  );
  const readNothing = judged.length === 0 && unreadable > 0 && searchFound > 0;
  if (!settled && (transientFailures > 0 || readNothing || searchFailed)) {
    throw new SourceUnavailable(
      `${unreadable} source pages could not be read or judged`,
    );
  }
  // An empty search still writes one row, so "nothing found" runs can be counted (data-model evidences.run_at).
  if (items.length === 0) items.push(emptySearchItem(searchQuery(), now));
  return items;
}

// Where the pages read so far stand (decide.ts): `enough` once two independent sources passed with a result,
// counted after grouping so a wire story on two sites is one (004 FR-006); `primary_alone` when only the primary
// source has it; `waiting` otherwise, or while a primary page says pending and no primary page has the result.
function ladderState(
  judged: ReadonlyArray<Omit<GatheredItem, 'gates' | 'passed'>>,
  gateWindow: Parameters<typeof runGates>[1],
): 'enough' | 'primary_alone' | 'waiting' {
  const primarySays = (says: string) =>
    judged.some(
      (item) =>
        item.draft.trustLevel === 'primary' &&
        item.draft.says === says &&
        item.draft.quoteFound !== false,
    );
  if (primarySays('entity_gone')) return 'enough'; // counted across runs, not answered by more pages
  const grouped = groupPassed(
    judged.map((item) => ({ ...item, ...runGates(item.draft, gateWindow) })),
  );
  const results = grouped.filter(
    (item) =>
      item.passed && (item.draft.says === 'hit' || item.draft.says === 'miss'),
  );
  const primaryFinal = results.some((item) => item.draft.trustLevel === 'primary');
  if (primarySays('pending') && !primaryFinal) return 'waiting';
  if (results.length >= 2) return 'enough';
  return primaryFinal ? 'primary_alone' : 'waiting';
}

function siteOf(url: string): string | null {
  const host = hostOf(url);
  return host ? registrableDomain(host) : null;
}

// Independence over the pages that passed: one witness per source, the best placed of its pages, and both
// sides kept when two placed pages of one source disagree (004 FR-006, FR-008a).
function groupPassed(gated: readonly GatheredItem[]): GatheredItem[] {
  const passedIndexes = gated.flatMap((item, index) =>
    item.passed && item.draft.sourceKind === 'web' ? [index] : [],
  );
  const independent = independenceOf(
    passedIndexes.map((index) => facts(gated[index]!)),
  );
  return gated.map((item, index) => {
    const at = passedIndexes.indexOf(index);
    if (at === -1) return item; // failed another gate, or a price feed: independence was never reached
    const ok = independent[at]!;
    return { ...item, gates: { ...item.gates, independent: ok }, passed: ok };
  });
}

// How much a page pins down, which is what breaks a tie between pages of one source — never what it says.
function facts(item: GatheredItem): GroupFacts {
  const identity = item.eventIdentity;
  const detail =
    (item.resultSummary ? 1 : 0) +
    (item.draft.eventDate ? 1 : 0) +
    (identity
      ? [
          identity.date,
          identity.competition,
          identity.round,
          identity.venue,
          identity.participants?.length,
        ].filter(Boolean).length
      : 0);
  return {
    url: item.draft.url,
    simhash: item.draft.simhash,
    originalSource: item.draft.originalSource,
    trustLevel: item.draft.trustLevel,
    eventMatch: item.draft.eventMatch,
    says: item.draft.says,
    detail,
  };
}

function emptySearchItem(searchQuery: string | null, now: Date): GatheredItem {
  const draft: EvidenceDraft = {
    sourceKind: 'web',
    basis: 'record',
    trustLevel: 'weak',
    says: 'irrelevant',
    eventDate: null,
    eventStart: null,
    url: null,
    retrievedAt: now,
    quoteFound: null,
    isFinalResult: false,
    originalSource: null,
    simhash: null,
    eventMatch: null,
    selfConsistent: null,
  };
  const gates: Gates = {
    trusted: false,
    quote_found: null,
    in_window: null,
    final: false,
    independent: null,
    relevant: null,
    consistent: null,
  };
  return {
    draft,
    gates,
    passed: false,
    value: null,
    sourceName: 'search',
    trustReason: null,
    contentSha256: null,
    searchQuery,
    modelId: null,
    instructionVersion: null,
    pageText: '',
  };
}
