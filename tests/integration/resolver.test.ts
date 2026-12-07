import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';
import {
  type Candle,
  type Coinbase,
  FeedUnavailable,
} from '../../src/feeds/coinbase.js';
import { type LlmClient, LlmSchemaError, LlmUnavailable } from '../../src/llm/client.js';
import { SourceUnavailable } from '../../src/resolve/fetch.js';
import {
  confirmOutcome,
  decideByHuman,
  listNeedsHuman,
  listToConfirm,
} from '../../src/resolve/manual.js';
import { type ResolverDeps, resolveDueClaims } from '../../src/resolve/resolver.js';
import type { ScoreEvidence } from '../../src/resolve/verifier.js';
import { VERIFIER_MODEL } from '../../src/resolve/fast-path.js';
import { SHADOW_CANDIDATE } from '../../src/resolve/shadow.js';
import { readFileSync } from 'node:fs';
import {
  correctRecent,
  recheckClaim,
  recheckRecent,
  rejudgeClaim,
  correctByHand,
  writeCorrection,
  correctStakedInHold,
  STAKED_REASON,
} from '../../src/resolve/recheck.js';
import type { EventIdentity } from '../../src/resolve/relevance.js';
import { insertClaim, setupTestDb, type TestDb, VALID_CONTRACT } from './helpers.js';

let t: TestDb;
before(async () => {
  t = await setupTestDb();
});
after(async () => {
  await t.close();
});
beforeEach(async () => {
  await t.truncateAll();
});

const LOCK = '2026-10-01T12:00:00Z';
const DEADLINE = '2026-10-05T23:59:59Z';
const AFTER = new Date('2026-10-06T01:00:00Z');

const WEB_CONTRACT = {
  ...VALID_CONTRACT,
  resolution_method: 'model',
  price: undefined,
  criterion: 'The FDA approves drug X for condition Y',
  deadline_at: DEADLINE,
  source: {
    ...VALID_CONTRACT.source,
    name: 'FDA approvals',
    kind: 'regulatory',
    locator: 'https://www.fda.gov/approvals',
  },
};

function days(from: string, n: number, close: (i: number) => number): Candle[] {
  const start = Date.parse(`${from}T00:00:00Z`);
  return Array.from({ length: n }, (_, i) => ({
    day: new Date(start + i * 86400e3).toISOString().slice(0, 10),
    close: close(i),
  }));
}

type WebPage = {
  says: string;
  quote: string | null;
  event_date: string | null;
  text: string;
  trust?: 'primary' | 'established' | 'weak';
  identity?: EventIdentity;
  basis?: 'record' | 'absence';
  winner?: string | null;
  documents?: string[]; // the page's own PDF links (009 FR-902)
};

function deps(
  options: {
    candles?: Candle[] | 'outage';
    search?: string[];
    pages?: Record<string, WebPage>;
    down?: string[];
    blocked?: string[];
    badJudge?: string[];
    arbiter?: 'malformed';
    searchFailsFrom?: number; // this search call and every later one is an outage
    redirects?: Record<string, string>; // a search link and the page it lands on
  } = {},
) {
  let searchCalls = 0;
  const calls = { web: 0, search: 0 };
  const coinbase = {
    productStatus: async () => {
      if (options.candles === 'outage') throw new FeedUnavailable('down');
      return 'online';
    },
    dailyCandles: async () => {
      if (options.candles === 'outage') throw new FeedUnavailable('down');
      return options.candles ?? [];
    },
  } as unknown as Coinbase;
  const llm = {
    mode: 'replay',
    groundedSearch: async () => {
      calls.web++;
      calls.search++;
      searchCalls++;
      if (options.searchFailsFrom !== undefined && searchCalls >= options.searchFailsFrom)
        throw new LlmUnavailable('search call failed: 429');
      return { queries: ['q'], urls: options.search ?? [], costs: [] };
    },
    generateJson: async ({
      input,
      operation,
    }: {
      input: string;
      operation: string;
    }) => {
      calls.web++;
      if (operation === 'arbitrate') {
        if (options.arbiter === 'malformed')
          throw new LlmSchemaError('bad arbiter json', [
            { provider: 'gemini', operation: 'arbitrate', units: 1, usdCost: 0.002 },
          ]);
        return {
          data: {
            decision: 'cannot_decide',
            deciding_index: null,
            outcome: null,
            notes: 'n',
          },
          costs: [],
        };
      }
      const url = (JSON.parse(input) as { page: { url: string } }).page.url;
      if (options.badJudge?.includes(url))
        throw new LlmSchemaError('bad judge json', [
          { provider: 'gemini', operation: 'judge', units: 1, usdCost: 0.001 },
        ]);
      const page = options.pages![url]!;
      return {
        data: {
          says: page.says,
          basis: page.basis ?? 'record',
          quote: page.quote,
          event_date: page.event_date,
          event_identity: page.identity ?? null,
          observed_result:
            page.winner === undefined ? null : { winner: page.winner, score: null },
          is_final_result: true,
          from_contract_source: false,
          source_trust: page.trust ?? 'primary',
          trust_reason: 'why',
          original_source: null,
          reasoning: 'r',
        },
        costs: [
          {
            provider: 'gemini' as const,
            operation: 'judge' as const,
            units: 1,
            usdCost: 0.001,
          },
        ],
      };
    },
  } as unknown as LlmClient;
  const fetchPage = async (link: string) => {
    const url = options.redirects?.[link] ?? link;
    if (options.down?.includes(url)) throw new SourceUnavailable(`${url} timed out`);
    if (options.blocked?.includes(url))
      throw new SourceUnavailable(`${url}: HTTP 403`, { transient: false });
    const page = options.pages?.[url];
    if (!page) throw new SourceUnavailable(`${url}: HTTP 404`, { transient: false });
    return {
      url,
      text: page.text,
      sha256: `sha-${url}`,
      simhash: null,
      retrievedAt: AFTER,
      extractor: 'visible-text.v1',
      documents: page.documents ?? [],
    };
  };
  const resolverDeps: ResolverDeps = {
    db: t.db,
    llm,
    coinbase,
    fetchPage: fetchPage as ResolverDeps['fetchPage'],
    judgeModelA: 'a',
    judgeModelB: 'b',
    arbiterModel: 'c',
  };
  return { deps: resolverDeps, calls };
}

async function lockedClaim(
  contract: object = { ...VALID_CONTRACT, deadline_at: DEADLINE },
) {
  return insertClaim(t.sql, 'locked', {
    contract: JSON.stringify(contract),
    deadline_at: DEADLINE,
    lock_at: LOCK,
    next_check_at: DEADLINE,
    resolution_method: (contract as { resolution_method: string }).resolution_method,
  });
}

const claimRow = async (id: string) =>
  (await t.sql`select status, next_check_at from claims where id = ${id}`)[0]!;
const resolutionRow = async (id: string) =>
  (await t.sql`select * from resolutions where claim_id = ${id}`)[0];
const evidenceCount = async (id: string) =>
  (await t.sql`select count(*)::int as n from evidences where claim_id = ${id}`)[0]!
    .n as number;

describe('price claims', () => {
  test('a close above the threshold → final HIT from the price feed; the web path is never called', async () => {
    const claim = await lockedClaim();
    const { deps: d, calls } = deps({
      candles: days('2026-10-01', 5, (i) => (i === 3 ? 150_001 : 100_000)),
    });
    assert.deepEqual(await resolveDueClaims(d, AFTER), {
      final: 1,
      needs_human: 0,
      waiting: 0,
      outage: 0,
      failed: 0,
    });
    assert.equal((await claimRow(claim.id)).status, 'resolved');
    const resolution = await resolutionRow(claim.id);
    assert.deepEqual(
      [resolution!.outcome, resolution!.decided_by, resolution!.review_status],
      ['hit', 'evidence', 'final'],
    );
    const [evidence] =
      await t.sql`select * from evidences where id = ${resolution!.deciding_evidence_id}`;
    assert.deepEqual(
      [
        evidence!.says,
        evidence!.trust_level,
        evidence!.event_date,
        Number(evidence!.value),
      ],
      ['hit', 'primary', '2026-10-04', 150001],
    );
    assert.equal(calls.web, 0);
  });

  test('a feed outage writes no evidence and no verdict; the claim waits and is retried later', async () => {
    const claim = await lockedClaim();
    assert.equal(
      (await resolveDueClaims(deps({ candles: 'outage' }).deps, AFTER)).outage,
      1,
    );
    assert.equal(await evidenceCount(claim.id), 0);
    assert.equal(await resolutionRow(claim.id), undefined);
    const row = await claimRow(claim.id);
    assert.equal(row.status, 'resolving');
    assert.ok(
      new Date(row.next_check_at).getTime() > AFTER.getTime(),
      'pushed back',
    );
    assert.equal(
      (await resolveDueClaims(deps({ candles: 'outage' }).deps, AFTER)).outage,
      0,
      'not due again yet',
    );
  });

  test('a gap that could hide the answer is never MISS: the claim waits', async () => {
    const claim = await lockedClaim();
    const gappy = days('2026-10-01', 5, () => 100_000).filter(
      (c) => c.day !== '2026-10-03',
    );
    assert.equal(
      (await resolveDueClaims(deps({ candles: gappy }).deps, AFTER)).waiting,
      1,
    );
    assert.equal(await resolutionRow(claim.id), undefined);
  });

  test('one resolution per claim across repeated runs', async () => {
    const claim = await lockedClaim();
    const d = deps({ candles: days('2026-10-01', 5, () => 100_000) }).deps;
    await resolveDueClaims(d, AFTER);
    await resolveDueClaims(d, new Date('2026-10-20T00:00:00Z'));
    assert.equal((await resolutionRow(claim.id))!.outcome, 'miss');
    assert.equal(await evidenceCount(claim.id), 1);
  });
});

describe('web claims', () => {
  const fda = 'https://www.fda.gov/approvals';
  const reuters = 'https://www.reuters.com/fda-approves-x';
  const wire = 'https://apnews.com/fda-approves-x';
  const quote = 'FDA approved drug X for condition Y';

  test('the contract record (primary) confirming → final HIT', async () => {
    const claim = await lockedClaim(WEB_CONTRACT);
    const pages = {
      [fda]: {
        says: 'hit',
        quote,
        event_date: '2026-10-03',
        text: `Today the ${quote} in adults.`,
      },
    };
    assert.equal((await resolveDueClaims(deps({ pages }).deps, AFTER)).final, 1);
    assert.equal((await resolutionRow(claim.id))!.outcome, 'hit');
  });

  test('a stale primary page saying pending: the run reads the next results and decides from them (#hwca8, 004 FR-016, FR-017)', async () => {
    const claim = await lockedClaim(WEB_CONTRACT);
    const fdaResults = 'https://www.fda.gov/approvals/2026-10';
    const filler = Array.from({ length: 7 }, (_, i) => `https://example${i}.org/x`);
    const pages: Record<string, WebPage> = {
      [fda]: { says: 'pending', quote: null, event_date: null, text: 'Upcoming decisions.' },
      ...Object.fromEntries(
        filler.map((url) => [url, { says: 'irrelevant', quote: null, event_date: null, text: 'other news', trust: 'established' as const }]),
      ),
      [fdaResults]: { says: 'hit', quote, event_date: '2026-10-03', text: `Today the ${quote} in adults.` },
      [reuters]: { says: 'hit', quote, event_date: '2026-10-03', text: `Reuters: ${quote}.`, trust: 'established' as const },
    };
    // The locator and seven fillers fill the eight pages; the results page is ninth in the search results.
    const search = [...filler, fdaResults, reuters];
    assert.equal((await resolveDueClaims(deps({ pages, search }).deps, AFTER)).final, 1);
    assert.equal((await resolutionRow(claim.id))!.outcome, 'hit');
    const read = await t.sql`select url from evidences where claim_id = ${claim.id}`;
    assert.ok(read.some((r) => r.url === fdaResults), 'the next result was read in the same run');
  });

  test('the ladder climbs 1, 3, 5, 7 pages and stops at the step where a second site has the result (004 FR-017)', async () => {
    const claim = await lockedClaim(WEB_CONTRACT);
    const links = Array.from({ length: 20 }, (_, i) => `https://site${i}.org/x`);
    const pages: Record<string, WebPage> = {
      [fda]: { says: 'irrelevant', quote: null, event_date: null, text: 'Approvals.' },
      ...Object.fromEntries(
        links.map((url, i) => [
          url,
          i === 7 || i === 8
            ? { says: 'hit', quote, event_date: '2026-10-03', text: `${quote} today.`, trust: 'established' as const }
            : { says: 'irrelevant', quote: null, event_date: null, text: `other news ${i}`, trust: 'established' as const },
        ]),
      ),
    };
    assert.equal((await resolveDueClaims(deps({ pages, search: links }).deps, AFTER)).final, 1);
    assert.equal((await resolutionRow(claim.id))!.outcome, 'hit');
    // Step 1 the record, step 2 links 0–2, step 3 links 3–7 (one result), step 4 links 8–14 (the second): 16 pages.
    assert.equal(await evidenceCount(claim.id), 16);
    const read = await t.sql`select url from evidences where claim_id = ${claim.id}`;
    assert.ok(!read.some((r) => r.url === links[15]), 'no step after the one that decided');
  });

  test('a page reached through a second link does not count toward a step (004 FR-017)', async () => {
    const claim = await lockedClaim(WEB_CONTRACT);
    const links = ['https://r/1', 'https://r/2', 'https://a.org/x', 'https://b.org/x', 'https://c.org/x'];
    const other = (i: number) => ({ says: 'irrelevant', quote: null, event_date: null, text: `other ${i}`, trust: 'established' as const });
    const pages: Record<string, WebPage> = {
      [fda]: other(0),
      [reuters]: other(1),
      'https://a.org/x': other(2),
      'https://b.org/x': other(3),
      'https://c.org/x': other(4),
    };
    const redirects = { 'https://r/1': reuters, 'https://r/2': reuters };
    await resolveDueClaims(deps({ pages, search: links, redirects }).deps, AFTER);
    // Step 1 the record; step 2 three new pages although four links were taken (r/2 is Reuters again); step 3 the last one.
    assert.equal(await evidenceCount(claim.id), 5);
  });

  test('nothing to find: the ladder stops after 4 searches (004 FR-017)', async () => {
    await lockedClaim(WEB_CONTRACT);
    const d = deps({ pages: { [fda]: { says: 'irrelevant', quote: null, event_date: null, text: 'x' } }, search: [] });
    await resolveDueClaims(d.deps, AFTER);
    assert.equal(d.calls.search, 4);
  });

  test('only the official source has the result: the cross-check stops after step 3, 9 pages (004 FR-017)', async () => {
    const claim = await lockedClaim(WEB_CONTRACT);
    const links = Array.from({ length: 20 }, (_, i) => `https://site${i}.org/x`);
    const pages: Record<string, WebPage> = {
      [fda]: { says: 'hit', quote, event_date: '2026-10-03', text: `Today the ${quote} in adults.` },
      ...Object.fromEntries(
        links.map((url, i) => [url, { says: 'irrelevant', quote: null, event_date: null, text: `other ${i}`, trust: 'established' as const }]),
      ),
    };
    assert.equal((await resolveDueClaims(deps({ pages, search: links }).deps, AFTER)).final, 1);
    assert.equal(await evidenceCount(claim.id), 9);
  });

  test('a search that fails part-way keeps the pages already read (004 FR-017)', async () => {
    const claim = await lockedClaim(WEB_CONTRACT);
    const pages: Record<string, WebPage> = {
      [fda]: { says: 'pending', quote: 'Decisions due', event_date: null, text: 'Decisions due.' },
      [reuters]: { says: 'irrelevant', quote: null, event_date: null, text: 'other', trust: 'established' as const },
    };
    const outcome = await resolveDueClaims(deps({ pages, search: [reuters], searchFailsFrom: 2 }).deps, AFTER);
    assert.equal(outcome.waiting, 1, 'the primary pending was stored: a wait, not an outage');
    assert.equal(await evidenceCount(claim.id), 2);
  });

  test('a quote not on the page fails the gate and does not count', async () => {
    const claim = await lockedClaim(WEB_CONTRACT);
    const pages = {
      [fda]: {
        says: 'hit',
        quote,
        event_date: '2026-10-03',
        text: 'Nothing about that here.',
      },
    };
    await resolveDueClaims(deps({ pages }).deps, AFTER);
    assert.equal(await resolutionRow(claim.id), undefined);
    const [evidence] =
      await t.sql`select passed, gates from evidences where claim_id = ${claim.id}`;
    assert.equal(evidence!.passed, false);
    assert.equal(evidence!.gates.quote_found, false);
  });

  test('a lone established source → needs human; the claim stays open, is not re-run, and a human decides it', async () => {
    const claim = await lockedClaim(WEB_CONTRACT);
    const pages = {
      [reuters]: {
        says: 'hit',
        quote,
        event_date: '2026-10-03',
        text: `Reuters: ${quote} on Saturday.`,
        trust: 'established' as const,
      },
    };
    const d = deps({ search: [reuters], pages });
    assert.equal((await resolveDueClaims(d.deps, AFTER)).needs_human, 1);
    assert.equal((await claimRow(claim.id)).status, 'resolving');
    assert.equal((await resolutionRow(claim.id))!.review_status, 'needs_human');
    assert.equal(
      (await resolveDueClaims(d.deps, new Date('2026-10-30T00:00:00Z'))).needs_human,
      0,
      'never re-run',
    );

    const [flagged] = await listNeedsHuman(t.db);
    const evidenceId = flagged!.evidence.find((e) => e.says === 'hit')!.id;
    await decideByHuman(t.db, {
      slug: claim.slug,
      outcome: 'hit',
      decidingEvidenceId: evidenceId,
      note: 'Checked the FDA letter.',
      now: AFTER,
    });
    const resolution = await resolutionRow(claim.id);
    assert.deepEqual(
      [resolution!.outcome, resolution!.decided_by, resolution!.review_status],
      ['hit', 'human', 'final'],
    );
    assert.equal((await claimRow(claim.id)).status, 'resolved');
    await assert.rejects(
      decideByHuman(t.db, {
        slug: claim.slug,
        outcome: 'miss',
        decidingEvidenceId: evidenceId,
        note: 'x',
        now: AFTER,
      }),
      /no resolution waiting/,
    );
  });

  test('a page rated primary off the contract source counts only as established', async () => {
    const claim = await lockedClaim(WEB_CONTRACT);
    const pages = {
      [reuters]: {
        says: 'hit',
        quote,
        event_date: '2026-10-03',
        text: `Reuters: ${quote} on Saturday.`,
        trust: 'primary' as const,
      },
    };
    assert.equal(
      (await resolveDueClaims(deps({ search: [reuters], pages }).deps, AFTER))
        .needs_human,
      1,
    );
    const [evidence] =
      await t.sql`select trust_level, trust_reason from evidences where claim_id = ${claim.id} and url = ${reuters}`;
    assert.deepEqual(
      [evidence!.trust_level, evidence!.trust_reason],
      ['established', 'why'],
    );
  });

  test('a final verdict adds one confirmation per agreeing site; wrong sites and re-runs add nothing', async () => {
    const pages = {
      [fda]: {
        says: 'hit',
        quote,
        event_date: '2026-10-03',
        text: `Today the ${quote} in adults.`,
      },
      [reuters]: {
        says: 'hit',
        quote,
        event_date: '2026-10-03',
        text: `Reuters: ${quote} on Saturday.`,
        trust: 'established' as const,
      },
      // Off-topic, not contradicting: a passed item that disagrees is a contradiction now and goes to the
      // arbiter, which is its own test below (001 FR-034).
      [wire]: {
        says: 'irrelevant',
        quote: 'another drug entirely',
        event_date: '2026-10-03',
        text: 'AP: a different drug today.',
        trust: 'established' as const,
      },
    };
    const d = deps({ search: [reuters, wire], pages }).deps;
    await lockedClaim(WEB_CONTRACT);
    await lockedClaim(WEB_CONTRACT);
    assert.equal((await resolveDueClaims(d, AFTER)).final, 2);
    await resolveDueClaims(d, new Date('2026-10-20T00:00:00Z'));
    const rows =
      await t.sql`select domain, agreed_count from sources order by domain`;
    assert.deepEqual(
      rows.map((r) => [r.domain, r.agreed_count]),
      [
        ['fda.gov', 2],
        ['reuters.com', 2],
      ],
    );
  });

  test('a trusted page that contradicts the others no longer loses to the top tier (001 FR-034)', async () => {
    // The live defect of 2026-10-11: a primary page that did not list the match beat three outlets
    // reporting the score, and a 3-0 win went out as a MISS.
    const pages = {
      [fda]: {
        says: 'miss',
        quote,
        event_date: '2026-10-03',
        text: `Today the ${quote} in adults.`,
      },
      [reuters]: {
        says: 'hit',
        quote,
        event_date: '2026-10-03',
        text: `Reuters: ${quote} on Saturday.`,
        trust: 'established' as const,
      },
    };
    const claim = await lockedClaim(WEB_CONTRACT);
    const d = deps({ search: [reuters], pages }).deps;
    await resolveDueClaims(d, AFTER);
    const row = await resolutionRow(claim.id);
    assert.notEqual(
      row?.review_status,
      'final',
      'a contradiction is never settled by whichever tier is highest',
    );
  });

  test('a page that times out while nothing else settles it is an outage, never a step toward VOID', async () => {
    const claim = await lockedClaim(WEB_CONTRACT);
    const d = deps({ search: [], down: [fda] }).deps;
    assert.equal((await resolveDueClaims(d, AFTER)).outage, 1);
    assert.equal(await evidenceCount(claim.id), 0);
    assert.equal(
      (await resolveDueClaims(d, new Date('2026-10-20T00:00:00Z'))).outage,
      1,
    );
    assert.equal(await resolutionRow(claim.id), undefined);
  });

  test('every page blocked (403) although search found pages → outage, never "nothing found"', async () => {
    const claim = await lockedClaim(WEB_CONTRACT);
    assert.equal(
      (
        await resolveDueClaims(
          deps({ search: [reuters], blocked: [fda, reuters] }).deps,
          AFTER,
        )
      ).outage,
      1,
    );
    assert.equal(await evidenceCount(claim.id), 0);
  });

  test('one page with an unusable judge answer is skipped; the run still counts', async () => {
    const claim = await lockedClaim(WEB_CONTRACT);
    const pages = {
      [fda]: {
        says: 'irrelevant',
        quote: null,
        event_date: null,
        text: 'Unrelated page.',
      },
      [reuters]: { says: 'hit', quote, event_date: '2026-10-03', text: 'x' },
    };
    assert.equal(
      (
        await resolveDueClaims(
          deps({ search: [reuters], pages, badJudge: [reuters] }).deps,
          AFTER,
        )
      ).waiting,
      1,
    );
    assert.equal(await evidenceCount(claim.id), 1);
  });

  test('a timeout does not throw away a primary "entity gone" in the same run', async () => {
    const claim = await lockedClaim(WEB_CONTRACT);
    const pages = {
      [fda]: {
        says: 'entity_gone',
        quote: 'product withdrawn',
        event_date: null,
        text: 'The product withdrawn from the list.',
      },
    };
    assert.equal(
      (
        await resolveDueClaims(
          deps({ search: [reuters], pages, down: [reuters] }).deps,
          AFTER,
        )
      ).waiting,
      1,
    );
    assert.equal(await evidenceCount(claim.id), 1);
  });

  test('still unreadable 30 days after the deadline → flagged for a human, no more paid retries', async () => {
    const claim = await lockedClaim(WEB_CONTRACT);
    const d = deps({ search: [], down: [fda] }).deps;
    assert.equal(
      (await resolveDueClaims(d, new Date('2026-11-06T00:00:00Z'))).needs_human,
      1,
    );
    assert.equal((await resolutionRow(claim.id))!.review_status, 'needs_human');
    assert.equal((await claimRow(claim.id)).status, 'resolving');
  });

  test('an unusable arbiter answer flags the claim for a human and records the arbiter cost', async () => {
    const claim = await lockedClaim(WEB_CONTRACT);
    const pages = {
      [reuters]: {
        says: 'hit',
        quote,
        event_date: '2026-10-03',
        text: `Reuters: ${quote} on Saturday.`,
        trust: 'established' as const,
      },
      [wire]: {
        says: 'miss',
        quote: 'rejected drug X',
        event_date: '2026-10-03',
        text: 'AP: FDA rejected drug X today.',
        trust: 'established' as const,
      },
    };
    assert.equal(
      (
        await resolveDueClaims(
          deps({ search: [reuters, wire], pages, arbiter: 'malformed' }).deps,
          AFTER,
        )
      ).needs_human,
      1,
    );
    assert.equal((await resolutionRow(claim.id))!.review_status, 'needs_human');
    const [cost] =
      await t.sql`select count(*)::int as n from cost_events where claim_id = ${claim.id} and operation = 'arbitrate'`;
    assert.equal(cost!.n, 1);
  });

  test('nothing found twice, 24 h apart → VOID proposed to a human, never MISS, never published', async () => {
    const claim = await lockedClaim(WEB_CONTRACT);
    const d = deps({ search: [] }).deps; // the locator also fails to load
    assert.equal((await resolveDueClaims(d, AFTER)).waiting, 1);
    const next = new Date((await claimRow(claim.id)).next_check_at);
    assert.equal((await resolveDueClaims(d, next)).needs_human, 1);
    const resolution = await resolutionRow(claim.id);
    assert.deepEqual(
      [resolution!.outcome, resolution!.review_status, resolution!.arbiter_notes],
      [null, 'needs_human', 'void proposed: insufficient_evidence'],
    );
    assert.notEqual((await claimRow(claim.id)).status, 'void');
  });
});

// 009 FR-902: 2remg went VOID while the issuer's page linked the report that held the figure.
describe("the issuer's linked report (009 FR-902)", () => {
  const fda = 'https://www.fda.gov/approvals';
  const report = 'https://www.fda.gov/files/approvals-2026.pdf';
  const quote = 'FDA approved drug X for condition Y';
  const silent = (documents: string[]) => ({
    says: 'irrelevant',
    quote: null,
    event_date: null,
    text: 'Our annual report is out.',
    documents,
  });
  const answer = {
    says: 'hit',
    quote,
    event_date: '2026-10-03',
    text: `On 3 October the ${quote}.`,
  };

  test("the issuer's page has no answer, the report it links does → HIT", async () => {
    const claim = await lockedClaim(WEB_CONTRACT);
    const pages = { [fda]: silent([report]), [report]: answer };
    assert.equal((await resolveDueClaims(deps({ pages }).deps, AFTER)).final, 1);
    assert.equal((await resolutionRow(claim.id))!.outcome, 'hit');
  });

  test("another site's linked report is not followed", async () => {
    const claim = await lockedClaim(WEB_CONTRACT);
    const other = 'https://www.reuters.com/fda-roundup';
    const pages = { [fda]: silent([]), [other]: silent([report]), [report]: answer };
    await resolveDueClaims(deps({ search: [other], pages }).deps, AFTER);
    const urls = await t.sql`select url from evidences where claim_id = ${claim.id}`;
    assert.ok(!urls.some((row) => row.url === report));
  });

  test('at most two reports per run; an unreadable one is nothing here, never an outage', async () => {
    const claim = await lockedClaim(WEB_CONTRACT);
    const links = ['a', 'b', 'c'].map((n) => `https://www.fda.gov/files/${n}.pdf`);
    const pages = { [fda]: silent(links), [links[1]!]: silent([]) }; // a.pdf unreadable, c.pdf over budget
    const summary = await resolveDueClaims(
      deps({ pages, blocked: [links[0]!] }).deps,
      AFTER,
    );
    assert.equal(summary.outage, 0);
    const urls = (
      await t.sql`select url from evidences where claim_id = ${claim.id}`
    ).map((row) => row.url);
    assert.ok(urls.includes(links[1]));
    assert.ok(!urls.includes(links[2]));
  });
});

describe('rechecking a verdict already given (001 FR-035)', () => {
  // The live defect of 2026-10-11: a primary page that had not listed the match beat three reports of
  // the score, and a 3-0 win went out as a MISS. The evidence was right; only the rule was wrong, so
  // re-deciding from what is already stored catches it and costs nothing.
  async function wrongMiss() {
    const claim = await lockedClaim(WEB_CONTRACT);
    const run = '2026-10-06T00:00:00Z';
    const base = {
      claim_id: claim.id,
      run_at: run,
      source_kind: 'web',
      trust_level: 'established',
      says: 'hit',
      basis: 'record',
      passed: true,
      gates: JSON.stringify({
        final: true,
        trusted: true,
        in_window: true,
        independent: true,
        quote_found: true,
      }),
      retrieved_at: run,
    };
    const [guardian] =
      await t.sql`insert into evidences ${t.sql({ ...base, source_name: 'theguardian.com', url: 'https://g/1', result_summary: 'City beat Liverpool 3-0' })} returning id`;
    await t.sql`insert into evidences ${t.sql({ ...base, source_name: 'independent.co.uk', url: 'https://i/1', result_summary: 'City 3-0 Liverpool' })}`;
    const [absent] = await t.sql`insert into evidences ${t.sql({
      ...base,
      source_name: 'premierleague.com',
      url: 'https://p/1',
      trust_level: 'primary',
      says: 'miss',
      basis: 'absence',
      gates: JSON.stringify({
        final: true,
        trusted: true,
        in_window: true,
        independent: true,
        quote_found: null,
      }),
    })} returning id`;
    await t.sql`insert into resolutions ${t.sql({ claim_id: claim.id, outcome: 'miss', decided_by: 'evidence', review_status: 'final', deciding_evidence_id: absent!.id, decided_at: run })}`;
    return { claim, guardian: guardian!.id as string };
  }

  test('a verdict the old rules got wrong is found, and correcting it is a separate step', async () => {
    const { claim, guardian } = await wrongMiss();
    const check = (await recheckClaim(t.db, claim.slug, AFTER))!;
    assert.equal(check.was, 'miss');
    // The stored absence row disagrees with the records that now decide it, which is reported (004 FR-008).
    assert.deepEqual(check.now, {
      kind: 'final',
      outcome: 'hit',
      decidingEvidenceId: guardian,
      absenceDisagreed: true,
    });
    assert.equal(check.differs, true);
    // Finding it changes nothing on its own: the published verdict stands until someone says so.
    assert.equal((await resolutionRow(claim.id))!.outcome, 'miss');
    assert.equal((await t.sql`select count(*)::int as n from corrections`)[0]!.n, 0);

    assert.equal(
      await writeCorrection(
        t.db,
        claim.slug,
        check,
        'an absence outranked three reports',
      ),
      true,
    );
    const [correction] =
      await t.sql`select from_outcome, to_outcome, posted_tweet_id from corrections where claim_id = ${claim.id}`;
    assert.deepEqual(
      [
        correction!.from_outcome,
        correction!.to_outcome,
        correction!.posted_tweet_id,
      ],
      ['miss', 'hit', null],
    );
    // The original verdict is frozen and stays: the record shows both (001 FR-035).
    assert.equal((await resolutionRow(claim.id))!.outcome, 'miss');
  });

  test('the owner corrects a standing verdict by hand, from the evidence already stored', async () => {
    // e9vtp: the fixed rules reach HIT, but re-judging would pass the claim's budget (004 T424).
    const { claim, guardian } = await wrongMiss();
    assert.equal(
      await correctByHand(
        t.db,
        claim.slug,
        'hit',
        guardian,
        'every report shows the subject won',
        2,
      ),
      true,
    );
    const [correction] =
      await t.sql`select from_outcome, to_outcome, decided_by, posted_tweet_id from corrections where claim_id = ${claim.id}`;
    assert.deepEqual(
      [
        correction!.from_outcome,
        correction!.to_outcome,
        correction!.decided_by,
        correction!.posted_tweet_id,
      ],
      ['miss', 'hit', 'human', null],
    );
    // The published resolution is frozen, as with any correction (001 FR-035).
    assert.equal((await resolutionRow(claim.id))!.outcome, 'miss');

    await assert.rejects(
      correctByHand(t.db, claim.slug, 'miss', guardian, 'same as it stands', 2),
      /already stands at miss/,
    );
    await assert.rejects(
      correctByHand(t.db, claim.slug, 'hit', randomUUID(), 'not our row', 2),
      /evidence row of this claim/,
    );
    await assert.rejects(
      correctByHand(t.db, claim.slug, 'hit', guardian, '  ', 2),
      /reason is required/,
    );
  });

  test('the recheck itself reports and never writes, and skips what it already corrected', async () => {
    const { claim } = await wrongMiss();
    const found = await recheckRecent(t.db, AFTER, 7);
    assert.deepEqual(
      found.filter((r) => r.differs).map((r) => r.slug),
      [claim.slug],
    );
    assert.equal(
      (await t.sql`select count(*)::int as n from corrections`)[0]!.n,
      0,
      'recheckRecent only reports; correctRecent writes',
    );

    // The finding outlives the sweep's window, so a verdict known to be wrong keeps saying so (003 FR-007a).
    const [finding] =
      await t.sql`select published_outcome, recheck_outcome, kind, cleared_at from recheck_findings where claim_id = ${claim.id}`;
    assert.deepEqual(
      [
        finding!.published_outcome,
        finding!.recheck_outcome,
        finding!.kind,
        finding!.cleared_at,
      ],
      ['miss', 'hit', 'differs', null],
    );

    await writeCorrection(t.db, claim.slug, found[0]!, 'tested');
    assert.deepEqual(
      (await recheckRecent(t.db, AFTER, 7)).map((r) => r.slug),
      [],
      'a corrected claim is not raised again',
    );
    // Cleared, never deleted: the row is the record that the loop closed.
    const [answered] =
      await t.sql`select cleared_at from recheck_findings where claim_id = ${claim.id}`;
    assert.ok(answered?.cleared_at, 'a correction answers the finding');
  });

  test('the Monday run corrects what the rules now decide differently, once', async () => {
    const { claim, guardian } = await wrongMiss();
    assert.deepEqual(await correctRecent(t.db, AFTER, 7), [claim.slug]);
    const [correction] =
      await t.sql`select from_outcome, to_outcome, decided_by, deciding_evidence_id from corrections where claim_id = ${claim.id}`;
    assert.deepEqual(
      [
        correction!.from_outcome,
        correction!.to_outcome,
        correction!.decided_by,
        correction!.deciding_evidence_id,
      ],
      ['miss', 'hit', 'evidence', guardian],
    );
    assert.equal(
      (await resolutionRow(claim.id))!.outcome,
      'miss',
      'the verdict stays frozen',
    );
    assert.deepEqual(await correctRecent(t.db, AFTER, 7), [], 'never twice');
  });

  // Spec 011 FR-1101/1103: corrections carry the contract's reason code, and staked claims in their hold are
  // re-decided hourly so a correction lands while the referee can still void.
  test('the rules write code 2 from the evidence the verdict rested on; a staked claim in its hold is corrected hourly', async () => {
    const { claim } = await wrongMiss();
    await t.sql`insert into settlement_outbox ${t.sql({ claim_id: claim.id, network: '84532', matched: true, outcome: 'miss', state: 'sent', sent_at: '2026-10-06T00:30:00Z' })}`;
    assert.deepEqual(await correctStakedInHold(t.db, AFTER), [claim.slug]);
    const [row] =
      await t.sql`select chain_reason, reason from corrections where claim_id = ${claim.id}`;
    assert.deepEqual([row!.chain_reason, row!.reason], [2, STAKED_REASON]);
    assert.deepEqual(await correctStakedInHold(t.db, AFTER), [], 'never twice');
  });

  test('a staked claim whose hold has passed, or with no matched stake, is left to the weekly run', async () => {
    const { claim } = await wrongMiss();
    await t.sql`insert into settlement_outbox ${t.sql({ claim_id: claim.id, network: '84532', matched: true, outcome: 'miss', state: 'sent', sent_at: '2026-10-01T00:00:00Z' })}`;
    assert.deepEqual(await correctStakedInHold(t.db, AFTER), []);
    const other = await wrongMiss();
    await t.sql`insert into settlement_outbox ${t.sql({ claim_id: other.claim.id, network: '84532', matched: false })}`;
    assert.deepEqual(await correctStakedInHold(t.db, AFTER), []);
  });

  test('the rules write code 2 even from a run read after the verdict: only a person names a changed source', async () => {
    const { claim } = await wrongMiss();
    // Pages read again after the verdict, as the second read before settlement does for every staked claim.
    const later = '2026-10-06T00:40:00Z';
    await t.sql`insert into evidences ${t.sql({ claim_id: claim.id, run_at: later, source_kind: 'web', source_name: 'bbc.co.uk', url: 'https://b/1', trust_level: 'established', says: 'hit', basis: 'record', passed: true, gates: JSON.stringify({ final: true, trusted: true, in_window: true, independent: true, quote_found: true }), retrieved_at: later, result_summary: 'City 3-0' })}`;
    await t.sql`insert into evidences ${t.sql({ claim_id: claim.id, run_at: later, source_kind: 'web', source_name: 'skysports.com', url: 'https://s/1', trust_level: 'established', says: 'hit', basis: 'record', passed: true, gates: JSON.stringify({ final: true, trusted: true, in_window: true, independent: true, quote_found: true }), retrieved_at: later, result_summary: 'City 3-0' })}`;
    assert.deepEqual(await correctRecent(t.db, AFTER, 7), [claim.slug]);
    const [row] =
      await t.sql`select chain_reason from corrections where claim_id = ${claim.id}`;
    assert.equal(
      row!.chain_reason,
      2,
      'a newer run is what the second read stores too: it proves no source change',
    );
  });

  test('a person can correct to VOID, with no deciding evidence; a code is required', async () => {
    const { claim } = await wrongMiss();
    await assert.rejects(
      correctByHand(
        t.db,
        claim.slug,
        'void',
        null,
        'the match was abandoned',
        0 as 2,
      ),
      /chain reason code/,
    );
    assert.equal(
      await correctByHand(
        t.db,
        claim.slug,
        'void',
        null,
        'the match was abandoned',
        3,
      ),
      true,
    );
    const [row] =
      await t.sql`select to_outcome, decided_by, chain_reason from corrections where claim_id = ${claim.id}`;
    assert.deepEqual(
      [row!.to_outcome, row!.decided_by, row!.chain_reason],
      ['void', 'human', 3],
    );
  });

  // 004 T415a. A free recheck re-reads stored answers, so it can only catch a rule that was wrong. The
  // racing verdict was wrong because the page was judged against another race — only fetching and judging
  // again can find that, and it costs money, so nothing schedules it.
  test('a re-judge fetches and judges again, and leaves the published verdict frozen', async () => {
    const claim = await lockedClaim(WEB_CONTRACT);
    const stale = '2026-10-06T00:00:00Z';
    const [old] =
      await t.sql`insert into evidences ${t.sql({ claim_id: claim.id, run_at: stale, source_kind: 'web', source_name: 'old.example', trust_level: 'primary', says: 'miss', basis: 'record', passed: true, gates: JSON.stringify({ final: true, trusted: true, in_window: true, independent: true, quote_found: true }), retrieved_at: stale, event_date: '2026-10-03' })} returning id`;
    await t.sql`insert into resolutions ${t.sql({ claim_id: claim.id, outcome: 'miss', decided_by: 'evidence', review_status: 'final', deciding_evidence_id: old!.id, decided_at: stale })}`;

    const url = 'https://www.fda.gov/approvals/x';
    const { deps: d } = deps({
      search: [url],
      pages: {
        [url]: {
          says: 'hit',
          quote: 'approved drug X',
          event_date: '2026-10-03',
          text: 'The FDA approved drug X.',
        },
      },
    });
    const check = (await rejudgeClaim(
      d,
      claim.slug,
      new Date('2026-10-07T01:00:00Z'),
    ))!;

    assert.equal(check.was, 'miss');
    assert.equal(check.now.kind, 'final');
    assert.equal(check.differs, true, 'fresh pages reach a different answer');
    assert.equal(
      (await resolutionRow(claim.id))!.outcome,
      'miss',
      'the published verdict is untouched',
    );
    assert.equal(
      await evidenceCount(claim.id),
      2,
      'the new run is written beside the old one, never over it',
    );
    const [spend] =
      await t.sql`select count(*)::int as n from cost_events where claim_id = ${claim.id}`;
    assert.ok(spend!.n > 0, 'and what it cost is recorded against the claim');

    assert.equal(
      await writeCorrection(
        t.db,
        claim.slug,
        check,
        'judged against the wrong race',
      ),
      true,
    );
  });

  test('a re-judge of a price claim reads the feed, not the web (review 2026-10-13)', async () => {
    const claim = await lockedClaim();
    const stale = '2026-10-06T00:00:00Z';
    const [old] =
      await t.sql`insert into evidences ${t.sql({ claim_id: claim.id, run_at: stale, source_kind: 'price_feed', source_name: 'coinbase', trust_level: 'primary', says: 'miss', basis: 'record', passed: true, gates: JSON.stringify({ final: true, trusted: true, in_window: true, independent: null, quote_found: null }), retrieved_at: stale, event_date: '2026-10-03' })} returning id`;
    await t.sql`insert into resolutions ${t.sql({ claim_id: claim.id, outcome: 'miss', decided_by: 'evidence', review_status: 'final', deciding_evidence_id: old!.id, decided_at: stale })}`;

    const { deps: d, calls } = deps({
      candles: days('2026-10-02', 3, () => 151000),
    });
    const check = (await rejudgeClaim(
      d,
      claim.slug,
      new Date('2026-10-07T01:00:00Z'),
    ))!;
    assert.equal(
      calls.web,
      0,
      'no search, no page fetch, no judge call for a price claim',
    );
    assert.equal(check.now.kind, 'final');
    const [row] =
      await t.sql`select source_kind from evidences where claim_id = ${claim.id} order by run_at desc limit 1`;
    assert.equal(row!.source_kind, 'price_feed');
  });

  test('a correction cannot be written twice, and a verdict that still stands cannot be corrected', async () => {
    const { claim } = await wrongMiss();
    const check = (await recheckClaim(t.db, claim.slug, AFTER))!;
    assert.equal(await writeCorrection(t.db, claim.slug, check, 'first'), true);
    assert.equal(await writeCorrection(t.db, claim.slug, check, 'second'), false);
    assert.equal(
      await writeCorrection(t.db, claim.slug, { ...check, differs: false }, 'no'),
      false,
    );
  });
});

describe("a page must be about the contract's own event (004 FR-002, FR-003)", () => {
  // The live failure of 2026-10-12. Four pages, three of them the official record. The meeting landing page
  // showed Race 1 and was judged "did not participate"; the page naming Race 2 was dropped for sharing its
  // domain. The claim was published MISS for a horse that won.
  const RACE_CONTRACT = {
    ...WEB_CONTRACT,
    criterion: 'Sunny Q wins Race 2 at Sha Tin on October 4, 2026',
    source: {
      ...WEB_CONTRACT.source,
      name: 'HKJC',
      kind: 'sports_results',
      locator: 'https://racing.hkjc.com/results',
      entity_id: 'Sha Tin Race 2 2026-10-04',
    },
  };
  const LANDING = 'https://racing.hkjc.com/localresults';
  const EXACT = 'https://racing.hkjc.com/resultsall?racedate=2026/10/04';
  const OUTLET =
    'https://www.sportinglife.com/racing/results/2026-10-04/sha-tin/kam-tin-handicap';

  const pages = {
    [LANDING]: {
      says: 'miss',
      quote: 'SHINYU KOKOROE',
      event_date: '2026-10-04',
      text: 'SHINYU KOKOROE won Race 1',
      identity: {
        date: '2026-10-04',
        competition: 'Sha Tin',
        round: 'Race 1',
        venue: 'Sha Tin',
        participants: ['SHINYU KOKOROE'],
      },
    },
    [EXACT]: {
      says: 'hit',
      quote: 'Sunny Q won Race 2',
      event_date: '2026-10-04',
      text: 'Sunny Q won Race 2',
      identity: {
        date: '2026-10-04',
        competition: 'Sha Tin',
        round: 'Race 2',
        venue: 'Sha Tin',
        participants: ['Sunny Q'],
      },
    },
    [OUTLET]: {
      says: 'hit',
      quote: 'Sunny Q won the Kam Tin Handicap',
      event_date: '2026-10-04',
      text: 'Sunny Q won the Kam Tin Handicap',
      trust: 'established' as const,
      identity: {
        date: '2026-10-04',
        competition: 'Sha Tin',
        round: null,
        venue: 'Sha Tin',
        participants: ['Sunny Q'],
      },
    },
  };

  test('the page showing another race decides nothing, and the right one settles it', async () => {
    const claim = await lockedClaim(RACE_CONTRACT);
    const { deps: d } = deps({ search: [LANDING, EXACT, OUTLET], pages });
    assert.equal((await resolveDueClaims(d, AFTER)).final, 1);

    const rows =
      await t.sql`select id, url, says, event_match, passed, gates from evidences where claim_id = ${claim.id} order by url`;
    const by = (url: string) => rows.find((r) => r.url === url)!;
    assert.equal(by(LANDING).event_match, 'no');
    assert.equal(
      by(LANDING).passed,
      false,
      'a Race 1 page cannot answer a Race 2 claim',
    );
    assert.equal(
      by(LANDING).says,
      'miss',
      'what it said is still stored, with the reason it did not count',
    );
    assert.equal(by(LANDING).gates.relevant, false);

    assert.equal(by(EXACT).event_match, 'yes');
    assert.equal(
      by(EXACT).passed,
      true,
      'and it is no longer dropped as a copy of the page that beat it',
    );

    // The outlet named the race only by its title, so it cannot be placed: conservative, and not needed.
    assert.equal(by(OUTLET).event_match, 'unknown');
    assert.equal(by(OUTLET).passed, false);

    const resolution = await resolutionRow(claim.id);
    assert.equal(
      resolution!.outcome,
      'hit',
      'the verdict that was published as a MISS',
    );
    assert.equal(resolution!.deciding_evidence_id, by(EXACT).id);
  });

  test('the same pages in reverse order reach the same verdict (SC-002)', async () => {
    const claim = await lockedClaim(RACE_CONTRACT);
    const { deps: d } = deps({ search: [OUTLET, EXACT, LANDING], pages });
    assert.equal((await resolveDueClaims(d, AFTER)).final, 1);
    const resolution = await resolutionRow(claim.id);
    assert.equal(
      resolution!.outcome,
      'hit',
      'the verdict no longer depends on which page was read first',
    );
    const [deciding] =
      await t.sql`select url from evidences where id = ${resolution!.deciding_evidence_id}`;
    assert.equal(deciding!.url, EXACT);
  });

  test('two pages of the official record that disagree go to the arbiter, not to whichever won (FR-008a)', async () => {
    const claim = await lockedClaim(RACE_CONTRACT);
    const other = 'https://racing.hkjc.com/resultsall?racedate=2026/10/04&alt';
    const conflicting = {
      ...pages,
      [other]: {
        says: 'miss',
        quote: 'Sunny Q was unplaced in Race 2',
        event_date: '2026-10-04',
        text: 'Sunny Q was unplaced in Race 2',
        identity: {
          date: '2026-10-04',
          competition: 'Sha Tin',
          round: 'Race 2',
          venue: 'Sha Tin',
          participants: ['Sunny Q'],
        },
      },
    };
    const { deps: d } = deps({ search: [EXACT, other], pages: conflicting });
    const run = await resolveDueClaims(d, AFTER);
    assert.deepEqual(
      [run.final, run.needs_human],
      [0, 1],
      'the arbiter could not decide, so a human is asked',
    );
    const rows =
      await t.sql`select url, passed from evidences where claim_id = ${claim.id} and passed = true order by url`;
    assert.equal(
      rows.length,
      2,
      'neither page was dropped to make the conflict go away',
    );
  });

  // 004 FR-007: the live rows that produced two wrong MISS verdicts. The official page had not listed the
  // match; that silence outranked three outlets reporting the score.
  test('silence from an official page no longer decides anything (FR-007)', async () => {
    const claim = await lockedClaim(WEB_CONTRACT);
    const fixtures = 'https://www.premierleague.com/matches';
    const guardian = 'https://www.theguardian.com/football/x';
    const sky = 'https://www.skysports.com/football/y';
    const { deps: d } = deps({
      search: [fixtures, guardian, sky],
      pages: {
        [fixtures]: {
          says: 'miss',
          quote: null,
          event_date: null,
          text: 'Fixtures',
          basis: 'absence',
          trust: 'primary',
        },
        [guardian]: {
          says: 'hit',
          quote: 'City beat Liverpool 3-0',
          event_date: '2026-10-03',
          text: 'City beat Liverpool 3-0',
        },
        [sky]: {
          says: 'hit',
          quote: 'Man City 3-0 Liverpool',
          event_date: '2026-10-03',
          text: 'Man City 3-0 Liverpool',
        },
      },
    });
    assert.equal((await resolveDueClaims(d, AFTER)).final, 1);

    const rows =
      await t.sql`select url, basis, passed, gates from evidences where claim_id = ${claim.id}`;
    const absence = rows.find((r) => r.basis === 'absence')!;
    assert.equal(
      absence.passed,
      false,
      'no endpoint is recorded as a complete record, so silence proves nothing',
    );
    assert.deepEqual(
      [absence.gates.in_window, absence.gates.quote_found],
      [false, false],
      'and it is held to the quote like any page',
    );
    assert.equal(
      (await resolutionRow(claim.id))!.outcome,
      'hit',
      'the verdict that was published as a MISS',
    );
  });

  // 004 FR-009: the third stored row of the racing run said `miss` beside "Sunny Q won the Kam Tin Handicap".
  test('a reading that contradicts its own result counts for nothing (FR-009)', async () => {
    const claim = await lockedClaim({ ...RACE_CONTRACT, subject: 'Sunny Q' });
    const article =
      'https://racingnews.hkjc.com/english/2026/10/04/david-hall-700-wins';
    const { deps: d } = deps({
      search: [article],
      pages: {
        [article]: {
          says: 'miss',
          quote: 'Sunny Q won the Class 5 Kam Tin Handicap',
          event_date: '2026-10-04',
          text: 'Sunny Q won the Class 5 Kam Tin Handicap (1000m).',
          trust: 'primary',
          winner: 'Sunny Q',
          identity: {
            date: '2026-10-04',
            competition: 'Sha Tin',
            round: 'Race 2',
            venue: 'Sha Tin',
            participants: ['Sunny Q'],
          },
        },
      },
    });
    assert.equal(
      (await resolveDueClaims(d, AFTER)).final,
      0,
      'it cannot settle the claim on a reading that argues with itself',
    );
    const [row] =
      await t.sql`select passed, gates from evidences where claim_id = ${claim.id}`;
    assert.equal(row!.gates.consistent, false);
    assert.equal(row!.passed, false);
  });

  // 004 FR-013. Measured in production on 2026-10-12: 47 judge calls over 47 judged pages, mean $0.0662 a
  // claim, worst $0.0843. The new fields ride on the call that was already paid for; nothing judges twice.
  test('each page is judged exactly once, whatever the new fields ask for (FR-013)', async () => {
    await lockedClaim(RACE_CONTRACT);
    let judged = 0;
    const { deps: d } = deps({ search: [LANDING, EXACT, OUTLET], pages });
    const counted = {
      ...d,
      llm: {
        ...d.llm,
        generateJson: async (args: { operation: string; input: string }) => {
          if (args.operation === 'judge') judged++;
          return d.llm.generateJson(args as never);
        },
      },
    } as typeof d;
    await resolveDueClaims(counted, AFTER);
    assert.equal(judged, 3, 'three pages, three readings — no second pass');
  });

  test('a claim whose contract names no round or day is judged as before', async () => {
    const claim = await lockedClaim(WEB_CONTRACT);
    const url = 'https://www.fda.gov/approvals/x';
    const { deps: d } = deps({
      search: [url],
      pages: {
        [url]: {
          says: 'hit',
          quote: 'approved',
          event_date: '2026-10-03',
          text: 'approved',
        },
      },
    });
    assert.equal((await resolveDueClaims(d, AFTER)).final, 1);
    const [row] =
      await t.sql`select event_match, passed from evidences where claim_id = ${claim.id}`;
    assert.equal(
      row!.event_match,
      'not_applicable',
      "nothing to compare: the judge's own answer stands",
    );
    assert.equal(row!.passed, true);
  });
});

describe('shadow mode: the local verifier is asked, recorded and ignored (003 FR-016)', () => {
  const fda = 'https://www.fda.gov/approvals';
  const reuters = 'https://www.reuters.com/fda-approves-x';
  const quote = 'FDA approved drug X for condition Y';
  const pages = {
    [fda]: {
      says: 'hit',
      quote,
      event_date: '2026-10-03',
      text: `Today the ${quote}.`,
    },
    [reuters]: {
      says: 'hit',
      quote,
      event_date: '2026-10-03',
      text: `Reuters: ${quote} on Saturday.`,
      trust: 'established' as const,
    },
  };
  const agrees: ScoreEvidence = async () => ({
    ok: true,
    model: VERIFIER_MODEL,
    entail: 0.95,
    contradict: 0.02,
    windows: 1,
    truncated: false,
    latencyMs: 5,
  });
  const verdict = async (id: string) =>
    (
      await t.sql`select outcome, decided_by, review_status, decided_at, void_reason, arbiter_model_id,
        verifier, verifier_confidence from resolutions where claim_id = ${id}`
    )[0];
  const shadowRows = (id: string) =>
    t.sql`select * from verifier_shadow where claim_id = ${id}`;

  test('the verdict is the one the paid path reaches alone, and one row records what the fast path would say', async () => {
    const alone = await lockedClaim(WEB_CONTRACT);
    await resolveDueClaims(deps({ search: [reuters], pages }).deps, AFTER);
    const shadowed = await lockedClaim(WEB_CONTRACT);
    const d = deps({ search: [reuters], pages }).deps;
    await resolveDueClaims({ ...d, verifier: agrees }, AFTER);

    assert.deepEqual(await verdict(shadowed.id), await verdict(alone.id));
    assert.equal((await verdict(shadowed.id))!.verifier, null);
    assert.equal((await shadowRows(alone.id)).length, 0);
    const rows = await shadowRows(shadowed.id);
    assert.equal(rows.length, 1);
    const resolution = await resolutionRow(shadowed.id);
    assert.deepEqual(
      [rows[0]!.would_finalise, rows[0]!.would_outcome, rows[0]!.paid_outcome],
      [true, 'hit', 'hit'],
    );
    assert.equal(rows[0]!.resolution_id, resolution!.id);
    assert.equal(rows[0]!.model, SHADOW_CANDIDATE);
  });

  test('a verifier that cannot be reached leaves a row with its error, and the verdict stands', async () => {
    const claim = await lockedClaim(WEB_CONTRACT);
    const down: ScoreEvidence = async () => ({
      ok: false,
      error: 'timeout',
      latencyMs: 20_000,
    });
    const d = deps({ search: [reuters], pages }).deps;
    assert.equal((await resolveDueClaims({ ...d, verifier: down }, AFTER)).final, 1);
    const [row] = await shadowRows(claim.id);
    assert.deepEqual(
      [row!.would_finalise, row!.error_tag, row!.min_confidence, row!.paid_outcome],
      [false, 'timeout', null, 'hit'],
    );
  });

  test('a price claim has no page to read and no shadow row', async () => {
    const claim = await lockedClaim();
    const d = deps({
      candles: days('2026-10-01', 5, (i) => (i === 3 ? 150_001 : 100_000)),
    });
    await resolveDueClaims({ ...d.deps, verifier: agrees }, AFTER);
    assert.equal((await shadowRows(claim.id)).length, 0);
  });

  test('a shadow row is never rewritten or removed', async () => {
    const claim = await lockedClaim(WEB_CONTRACT);
    const d = deps({ search: [reuters], pages }).deps;
    await resolveDueClaims({ ...d, verifier: agrees }, AFTER);
    await assert.rejects(
      t.sql`update verifier_shadow set would_outcome = 'miss' where claim_id = ${claim.id}`,
    );
    await assert.rejects(
      t.sql`delete from verifier_shadow where claim_id = ${claim.id}`,
    );
  });

  test('confirmed outcomes make the go-live count: one per event, and a wrong one is counted (SC-005)', async () => {
    const d = { ...deps({ search: [reuters], pages }).deps, verifier: agrees };
    const [a, b, c] = [
      await lockedClaim(WEB_CONTRACT),
      await lockedClaim(WEB_CONTRACT),
      await lockedClaim(WEB_CONTRACT),
    ];
    await resolveDueClaims(d, AFTER);
    const waiting = await listToConfirm(t.db);
    assert.equal(waiting.length, 3);
    assert.ok(
      !('would_outcome' in waiting[0]!),
      'the person checks the outcome, not the model',
    );

    const unshadowed = await lockedClaim();
    await assert.rejects(
      confirmOutcome(t.db, { slug: unshadowed.slug, outcome: 'hit', eventKey: 'x' }),
      /no shadow answer/,
    );
    await confirmOutcome(t.db, {
      slug: a.slug,
      outcome: 'hit',
      eventKey: 'fda-x-2026',
    });
    // A different case and spacing is still the same event.
    await confirmOutcome(t.db, {
      slug: b.slug,
      outcome: 'hit',
      eventKey: '  FDA-X-2026 ',
    });
    await confirmOutcome(t.db, {
      slug: c.slug,
      outcome: 'miss',
      eventKey: 'other-event',
    });
    await assert.rejects(
      confirmOutcome(t.db, {
        slug: a.slug,
        outcome: 'miss',
        eventKey: 'fda-x-2026',
      }),
      /already confirmed/,
    );

    const count = await t.sql.unsafe(
      readFileSync('status/shadow_count.sql', 'utf8'),
    );
    assert.deepEqual(
      count.map((r) => ({ ...r })),
      [
        {
          model: SHADOW_CANDIDATE,
          shadow_claims: 3,
          failed: 0,
          would_finalise: 3,
          to_confirm: 0,
          eligible_events: 2,
          wrong_events: 1,
        },
      ],
    );
  });
});

describe('follower claims locked as web claims', () => {
  // ymjep (2026-11-06): the account only in the source's profile URL; a web search would have found nothing.
  const YMJEP = {
    ...WEB_CONTRACT,
    criterion: 'Bhoomi reaches 1000 followers on X',
    source: {
      ...WEB_CONTRACT.source,
      name: 'X',
      kind: 'social_media',
      locator: 'https://x.com/Bhoomi1021',
      entity_id: 'Bhoomi1021',
    },
  };

  test('the profile in the source is read from the X API, never searched', async () => {
    const claim = await lockedClaim(YMJEP);
    const d = deps();
    d.deps.x = {
      getUserByUsername: async (username) => ({ id: '777', username }),
      getFollowerCount: async (id) => (id === '777' ? 1043 : 0),
    };
    assert.equal((await resolveDueClaims(d.deps, AFTER)).final, 1);
    assert.equal((await resolutionRow(claim.id))!.outcome, 'hit');
    assert.equal(d.calls.web, 0, 'no web search, no judge');
    const locked = (
      await t.sql`select contract from claims where id = ${claim.id}`
    )[0]!;
    assert.equal(
      locked.contract.source.locator,
      'https://x.com/Bhoomi1021',
      'the lock stands',
    );
  });

  test('a failed handle lookup is an outage: the claim waits, no VOID', async () => {
    const claim = await lockedClaim(YMJEP);
    const d = deps();
    d.deps.x = {
      getUserByUsername: async () => {
        throw new Error('503');
      },
    };
    assert.equal((await resolveDueClaims(d.deps, AFTER)).outage, 1);
    assert.equal(await resolutionRow(claim.id), undefined);
    assert.equal(d.calls.web, 0);
  });
});
