// Spec 010 class D (ADR 013): a claim has one published verdict — the final resolution, replaced by its correction —
// and every surface that shows, counts or pays on a verdict tells that one.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { weekCounts } from '../../src/content/record-run.js';
import type { ResolverDeps } from '../../src/resolve/resolver.js';
import { confirmStakedVerdicts } from '../../src/resolve/settlement.js';
import { authorPage } from '../../src/web/author-page.js';
import { homePage } from '../../src/web/home-page.js';
import { buildServer } from '../../src/web/server.js';
import { KNOWN_NETWORKS } from '../../src/wager/networks.js';
import { insertClaim, insertEvidence, setupTestDb, type TestDb } from './helpers.js';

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

const NOW = new Date('2027-01-02T12:00:00Z');

// A HIT decided from evidence, then corrected to MISS by a person.
async function correctedClaim() {
  const claim = await insertClaim(t.sql, 'resolving', {
    deadline_at: '2026-12-31T23:59:59Z',
  });
  const evidence = await insertEvidence(t.sql, claim.id);
  await t.sql`insert into resolutions ${t.sql({
    claim_id: claim.id,
    outcome: 'hit',
    decided_by: 'evidence',
    review_status: 'final',
    decided_at: '2027-01-01T01:00:00Z',
    deciding_evidence_id: evidence.id,
  })}`;
  await t.sql`update claims set status = 'resolved' where id = ${claim.id}`;
  await t.sql`insert into positions ${t.sql({ claim_id: claim.id, x_user_id: '200', stance: 'agree', is_author: true })}`;
  await t.sql`insert into corrections ${t.sql({
    claim_id: claim.id,
    from_outcome: 'hit',
    to_outcome: 'miss',
    reason: 'the score was 0-1',
    decided_by: 'human',
    chain_reason: 2,
  })}`;
  return claim;
}

const count = (page: string, outcome: string) =>
  Number(new RegExp(`<dd class="${outcome}">(\\d+)</dd>`).exec(page)?.[1] ?? NaN);

describe('one published verdict on every surface', () => {
  test('the claim, author and wager pages show the corrected verdict', async () => {
    const claim = await correctedClaim();
    const testnet = {
      ...KNOWN_NETWORKS[84532]!,
      key: '84532',
      symbol: 'tokens' as const,
      chainId: 84532,
      version: 1 as const,
      escrow: '0x6281F12b4d4AB4bC3d53719A209381F81aFC0A72',
      token: '0x5C2cfb7a6a87cbD0D927EDe2ea01BFc8C816c2d7',
    };
    const app = buildServer({ db: t.db, now: () => NOW, wager: [testnet] });
    assert.match(
      (await app.inject(`/claim/${claim.slug}`)).body,
      /<strong class="miss">MISS<\/strong>/,
    );
    const author = (await authorPage(t.db, '200'))!;
    // The author agreed, and the published verdict is MISS: wrong, counted as such.
    assert.match(author, /<span class="hit">0 right<\/span>/);
    assert.match(author, /<span class="miss">1 wrong<\/span>/);
    assert.match((await app.inject(`/claim/${claim.slug}/wager`)).body, /MISS/);
  });

  test('the home page counts the corrected verdict', async () => {
    await correctedClaim();
    const page = await homePage(t.db, NOW);
    assert.deepEqual([count(page, 'hit'), count(page, 'miss')], [0, 1]);
  });

  test('the Friday record counts the corrected verdict', async () => {
    await correctedClaim();
    const counts = await weekCounts(t.db, NOW);
    assert.deepEqual([counts.hit, counts.miss], [0, 1]);
  });

  test('settlement confirms the published verdict, not the one it replaced', async () => {
    const claim = await correctedClaim();
    await t.sql`insert into settlement_outbox ${t.sql({ claim_id: claim.id, network: '84532', matched: false })}`;
    const result = await confirmStakedVerdicts({ db: t.db } as ResolverDeps, NOW);
    assert.equal(result.confirmed, 1);
    const [row] =
      await t.sql`select outcome, state from settlement_outbox where claim_id = ${claim.id}`;
    assert.deepEqual([row!.outcome, row!.state], ['miss', 'pending']);
  });

  // Spec 011 FR-1112: with a stake matched, a person's correction is already the second look; no pages are read
  // again (the deps here could not read any), and the corrected verdict is what settles.
  test('a person’s correction of a staked claim is the second look: confirmed without a re-read', async () => {
    const claim = await correctedClaim();
    await t.sql`insert into settlement_outbox ${t.sql({ claim_id: claim.id, network: '84532', matched: true })}`;
    const result = await confirmStakedVerdicts({ db: t.db } as ResolverDeps, NOW);
    assert.equal(result.confirmed, 1);
    const [row] =
      await t.sql`select outcome, state from settlement_outbox where claim_id = ${claim.id}`;
    assert.deepEqual([row!.outcome, row!.state], ['miss', 'pending']);
  });
});
