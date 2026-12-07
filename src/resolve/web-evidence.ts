// Non-price claims: search → fetch → judge each page → trust → gates (research R4). Page text and quotes
// live only in memory for this run; what survives is the evidence row (link, hash, answer, gates).
import { SCHEDULED_EVENT_KINDS } from '../contract/schema.js';
import type { Contract } from '../contract/schema.js';
import { type CallCost, type LlmClient, LlmSchemaError } from '../llm/client.js';
import { JUDGE_VERSION, judgePage, searchSources } from '../llm/judges.js';
import { log } from '../log.js';
import { type PageFetcher, SourceUnavailable } from './fetch.js';
import { settles } from './decide.js';
import { type EvidenceDraft, type Gates, runGates } from './gates.js';
import { selfConsistent } from './consistency.js';
import { type GroupFacts, independenceOf } from './groups.js';
import { contractEventKey, type EventIdentity, matchEvent } from './relevance.js';
import { capTrust, hostOf, registrableDomain } from './trust.js';

const MAX_PAGES = 8;
const MAX_DOCUMENTS = 2; // the issuer's linked reports per run, on top of MAX_PAGES (009 FR-902)
const LADDER_PAGES = 3; // read once more when the first pages would leave the claim waiting (004 FR-017)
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
  // Two independent search passes (outages propagate: no evidence, retry next run).
  const passA = await searchSources(
    deps.llm,
    deps.judgeModelA,
    contract,
    window,
    1,
    knownSources,
  );
  costs.push(...passA.costs);
  const passB = await searchSources(
    deps.llm,
    deps.judgeModelB,
    contract,
    window,
    2,
    knownSources,
  );
  costs.push(...passB.costs);
  const queries = [...new Set([...passA.queries, ...passB.queries])];
  const searchQuery = queries.join(' | ').slice(0, 500) || null;
  const found = [...new Set([...passA.urls, ...passB.urls])];

  // The contract's own record is always read (also for absence evidence after the deadline).
  const urls = [...new Set([contract.source.locator, ...found])].slice(0, MAX_PAGES);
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
  let laddered = false;
  for (let next = 0; ; next++) {
    // The pages read would leave the claim waiting: read the next results, then search once more (004 FR-017).
    if (next >= urls.length) {
      if (laddered || !leavesWaiting(judged, gateWindow)) break;
      laddered = true;
      let more = found.filter((url) => !urls.includes(url));
      if (more.length < LADDER_PAGES) {
        const passC = await searchSources(
          deps.llm,
          deps.judgeModelA,
          contract,
          window,
          3,
          knownSources,
        );
        costs.push(...passC.costs);
        more = [
          ...new Set([...more, ...passC.urls.filter((url) => !urls.includes(url))]),
        ];
      }
      log('info', 'more sources read', {
        event: 'evidence.ladder',
        pages: Math.min(more.length, LADDER_PAGES),
      });
      if (more.length === 0) break;
      urls.push(...more.slice(0, LADDER_PAGES));
    }
    const url = urls[next]!;
    let page;
    try {
      page = await deps.fetchPage(url);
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
      continue;
    }
    if (seen.has(page.url)) continue;
    seen.add(page.url);
    // A linked report that redirected off the issuer's site is not the issuer's report (009 review H2).
    if (documents.has(url) && siteOf(page.url) !== issuerSite) {
      log('warn', 'linked document left the issuer site', {
        event: 'evidence.document_offsite',
        url,
        final: page.url,
      });
      continue;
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
        searchQuery,
        modelId: deps.judgeModelA,
        instructionVersion: deps.judgeVersion ?? JUDGE_VERSION,
        pageText: page.text,
      });
      // The issuer's page had no answer: read the reports it links on its own site (009 FR-902).
      if (
        judgement.says !== 'hit' &&
        judgement.says !== 'miss' &&
        issuerSite &&
        siteOf(page.url) === issuerSite
      )
        for (const link of page.documents)
          if (documentsLeft > 0 && !urls.includes(link)) {
            urls.push(link);
            documents.add(link);
            documentsLeft--;
          }
    } catch (error) {
      if (!(error instanceof LlmSchemaError)) throw error;
      costs.push(...error.costs);
      unreadable++;
      log('warn', 'judge answer unusable; page skipped', {
        event: 'evidence.judge_malformed',
        url: page.url,
      });
    }
  }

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
  const readNothing = judged.length === 0 && unreadable > 0 && found.length > 0;
  if (!settled && (transientFailures > 0 || readNothing)) {
    throw new SourceUnavailable(
      `${unreadable} source pages could not be read or judged`,
    );
  }
  // An empty search still writes one row, so "nothing found" runs can be counted (data-model evidences.run_at).
  if (items.length === 0) items.push(emptySearchItem(searchQuery, now));
  return items;
}

// The run as read so far would wait: a primary page says pending and none of the primary source passed with
// the result, or no page passed with a result at all (decide.ts, 004 FR-016).
function leavesWaiting(
  judged: ReadonlyArray<Omit<GatheredItem, 'gates' | 'passed'>>,
  gateWindow: Parameters<typeof runGates>[1],
): boolean {
  const results = judged.filter(
    (item) =>
      (item.draft.says === 'hit' || item.draft.says === 'miss') &&
      runGates(item.draft, gateWindow).passed,
  );
  const pendingHeld =
    judged.some(
      (item) =>
        item.draft.trustLevel === 'primary' &&
        item.draft.says === 'pending' &&
        item.draft.quoteFound !== false,
    ) && !results.some((item) => item.draft.trustLevel === 'primary');
  return pendingHeld || results.length === 0;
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
