// Spec 012 US6 (T1225, SC-1205): claim pages cached under the claim row's version are fresh on the first request
// after any write to the claim, with no invalidator running; author pages live 30 s or until the invalidator drops
// them; the cache down serves from the database; the rate limit counts in Redis when it is up.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { createClient } from 'redis';
import { claimPageKey } from '../../src/cache/page-cache.js';
import { type Cache, createCache } from '../../src/cache/redis.js';
import { toEnvelope } from '../../src/events/envelope.js';
import { invalidateFor } from '../../src/events/invalidator.js';
import { readEvent } from '../../src/events/reader.js';
import { recordEvent } from '../../src/events/record.js';
import { events } from '../../src/db/schema.js';
import { buildServer } from '../../src/web/server.js';
import { eq, sql } from 'drizzle-orm';
import {
  insertClaim,
  insertEvidence,
  insertPosition,
  setupTestDb,
  type TestDb,
} from './helpers.js';

const REDIS = process.env.REDIS_URL ?? 'redis://localhost:6379';
const NOW = new Date('2027-01-02T00:00:00Z');

let t: TestDb;
let cache: Cache;
const raw = createClient({ url: REDIS });

before(async () => {
  t = await setupTestDb();
  await raw.connect();
  cache = createCache(REDIS);
  // The client connects in the background; a page before then would simply be a miss.
  for (let i = 0; i < 50 && (await cache.get('ready')) === null; i++) {
    await cache.set('ready', '1', 60);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
});
after(async () => {
  await cache.close();
  await raw.close();
  await t.close();
});
beforeEach(async () => {
  await t.truncateAll();
  await raw.flushDb();
});

const app = (deps: { cache?: Cache; rateLimitPerMinute?: number } = {}) =>
  buildServer({ db: t.db, now: () => NOW, cache, ...deps });

async function page(path: string, server = app()) {
  const res = await server.inject(path);
  return { status: res.statusCode, from: res.headers['x-cache'], body: res.body };
}

// Served once from the database and once from the cache; then `write` commits and the next request is fresh.
async function freshAfter(
  slug: string,
  what: string,
  write: () => Promise<unknown>,
) {
  await page(`/claim/${slug}`);
  assert.equal((await page(`/claim/${slug}`)).from, 'hit', `${what}: cached before`);
  await write();
  const next = await page(`/claim/${slug}`);
  assert.equal(
    next.from,
    'miss',
    `${what}: rendered anew on the first request after it`,
  );
  return next.body;
}

async function judge(claimId: string, slug: string, outcome: 'hit' | 'miss') {
  const evidence = await insertEvidence(t.sql, claimId, { says: outcome });
  await t.db.transaction(async (tx) => {
    await tx.execute(
      sql`insert into resolutions (claim_id, outcome, decided_by, review_status, decided_at, deciding_evidence_id)
       values (${claimId}, ${outcome}, 'evidence', 'final', ${NOW.toISOString()}, ${evidence.id})`,
    );
    await tx.execute(
      sql`update claims set status = 'resolved' where id = ${claimId}`,
    );
    await recordEvent(
      tx,
      claimId,
      'claim.judged',
      { slug, authorXUserId: '200', outcome, decidedBy: 'evidence' },
      NOW,
    );
  });
}

describe('the claim page cache', () => {
  test('a repeat is a hit; an amendment, a lock, an expiry, a verdict, a verdict reply and a correction are each fresh at once', async () => {
    const drafted = await insertClaim(t.sql, 'draft');
    await freshAfter(
      drafted.slug,
      'an amendment',
      () => t.sql`update claims set source_version = 'v2' where id = ${drafted.id}`,
    );
    await freshAfter(
      drafted.slug,
      'the lock',
      () => t.sql`update claims set status = 'locked' where id = ${drafted.id}`,
    );

    const expiring = await insertClaim(t.sql, 'draft');
    await freshAfter(
      expiring.slug,
      'the expiry',
      () => t.sql`update claims set status = 'expired' where id = ${expiring.id}`,
    );

    const judged = await insertClaim(t.sql, 'resolving');
    await freshAfter(judged.slug, 'the verdict', () =>
      judge(judged.id, judged.slug, 'miss'),
    );
    await freshAfter(
      judged.slug,
      'the verdict reply',
      () =>
        t.sql`update claims set verdict_reply_at = ${NOW.toISOString()}, verdict_reply_tweet_id = '77' where id = ${judged.id}`,
    );
    const corrected = await freshAfter(judged.slug, 'the correction', () =>
      t.db.transaction(async (tx) => {
        await tx.execute(
          sql`insert into corrections (claim_id, from_outcome, to_outcome, reason, chain_reason, decided_by)
           values (${judged.id}, 'miss', 'hit', 'an absence outranked three reports', 2, 'evidence')`,
        );
        await recordEvent(
          tx,
          judged.id,
          'claim.corrected',
          {
            slug: judged.slug,
            authorXUserId: '200',
            from: 'miss',
            to: 'hit',
            decidedBy: 'evidence',
            reasonCode: 2,
          },
          NOW,
        );
      }),
    );
    assert.match(corrected.replace(/\s+/g, ' '), /was MISS: an absence outranked/);
  });

  test('two writes in one transaction give two keys', async () => {
    const claim = await insertClaim(t.sql, 'draft');
    const keys = [await claimPageKey(t.db, claim.slug)];
    await t.sql.begin(async (tx) => {
      await tx`update claims set source_version = 'v2' where id = ${claim.id}`;
      await tx`update claims set source_version = 'v3' where id = ${claim.id}`;
    });
    keys.push(await claimPageKey(t.db, claim.slug));
    assert.notEqual(keys[0], keys[1]);
    assert.match(keys[1]!, /:2$/);
  });

  test('a wager page is never cached', async () => {
    const claim = await insertClaim(t.sql, 'draft');
    const res = await app().inject(`/claim/${claim.slug}/wager`);
    assert.equal(res.headers['x-cache'], undefined);
    assert.deepEqual(await raw.keys('page:*'), []);
  });

  test('the cache down: pages come from the database', async () => {
    const down = createCache('redis://localhost:1');
    try {
      const claim = await insertClaim(t.sql, 'locked');
      await insertPosition(t.sql, claim.id);
      const server = app({ cache: down });
      for (let i = 0; i < 2; i++) {
        const res = await page(`/claim/${claim.slug}`, server);
        assert.equal(res.status, 200);
        assert.equal(res.from, 'miss');
      }
      assert.equal((await page('/u/200', server)).status, 200);
    } finally {
      await down.close();
    }
  });
});

describe('the author page cache', () => {
  test('cached 30 s, and dropped by the invalidator on a verdict', async () => {
    const claim = await insertClaim(t.sql, 'resolving');
    await insertPosition(t.sql, claim.id);
    assert.equal((await page('/u/200')).from, 'miss');
    assert.equal((await page('/u/200')).from, 'hit');
    const ttl = await raw.ttl('page:author:200');
    assert.ok(ttl > 0 && ttl <= 30, `ttl ${ttl}`);

    await judge(claim.id, claim.slug, 'hit');
    const [judged] = await t.db
      .select()
      .from(events)
      .where(eq(events.type, 'claim.judged'));
    await readEvent(
      t.db,
      'page-cache:v1',
      { eventId: judged!.id, value: JSON.stringify(toEnvelope(judged!)) },
      invalidateFor(cache),
    );
    const after = await page('/u/200');
    assert.equal(after.from, 'miss', 'rendered anew, the verdict on it');
    assert.match(after.body, /1 right/);
  });
});

describe('the rate limit', () => {
  test('counted in Redis: over the limit is 429 with retry-after, another address is unaffected', async () => {
    const server = app({ rateLimitPerMinute: 2 });
    const from = (remoteAddress: string) =>
      server.inject({ url: '/favicon.ico', remoteAddress });
    assert.equal((await from('203.0.113.1')).statusCode, 200);
    assert.equal((await from('203.0.113.1')).statusCode, 200);
    const over = await from('203.0.113.1');
    assert.equal(over.statusCode, 429);
    const wait = Number(over.headers['retry-after']);
    assert.ok(wait >= 1 && wait <= 60);
    assert.equal((await from('203.0.113.2')).statusCode, 200);
    assert.equal((await raw.keys('rate:203.0.113.1:*')).length, 1);
  });
});
