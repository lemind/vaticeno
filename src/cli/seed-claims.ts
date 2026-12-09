// npm run seed:claims -- --count 200 — claims for the local cluster's pages and load runs (spec 012 T1236): drafts
// in their edit window and locked claims waiting on their deadline, from 20 authors. Local databases only; run
// events:backfill after, so the log has their events.
import { createHash, randomInt } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { newSlug } from '../contract/slug.js';
import { getDb } from '../db/client.js';
import { claims, positions, settlementOutbox } from '../db/schema.js';
import { log } from '../log.js';
import { wagerNetworks } from '../wager/networks.js';
import { cliArgs, runCli } from './run.js';

// This machine and the local cluster's own database services.
const LOCAL_HOSTS = new Set([
  'localhost',
  '127.0.0.1',
  '[::1]',
  'postgres',
  'pgbouncer',
]);
const AUTHORS = 20;
const DAY_MS = 86_400_000;

await runCli('seed-claims', async (config) => {
  const { values } = cliArgs({ count: { type: 'string', default: '200' } });
  const count = Number(values.count);
  if (!Number.isInteger(count) || count < 1)
    throw new Error('--count is a whole number');
  const host = new URL(config.DATABASE_URL).hostname;
  if (!LOCAL_HOSTS.has(host))
    throw new Error(`${host} is not a local database; seeds go to local ones only`);

  const db = getDb();
  // A locked seed is locked as src/lifecycle/lock.ts locks: one settlement row per network.
  const keys = wagerNetworks(config).map((n) => n.key);
  const networks = keys.length ? keys : ['84532'];
  const now = Date.now();
  for (let i = 0; i < count; i++) {
    const locked = i % 2 === 0;
    const created = new Date(
      now - (locked ? randomInt(1, 30) * DAY_MS : 5 * 60_000),
    );
    const deadline = new Date(now + randomInt(7, 180) * DAY_MS);
    const threshold = 100_000 + 1_000 * randomInt(0, 100);
    const author = String(1000 + (i % AUTHORS));
    const contract = {
      subject: 'BTC',
      criterion: `BTC-USD daily close above ${threshold}`,
      deadline_at: deadline.toISOString(),
      source: {
        name: 'Coinbase BTC-USD daily candles',
        kind: 'crypto_price',
        locator: 'https://api.exchange.coinbase.com/products/BTC-USD/candles',
        scope: 'BTC-USD',
        entity_id: 'BTC-USD',
        absence_is_meaningful: false,
        fallback: 'same_issuer_only',
      },
      negative_condition: `no daily close above ${threshold} in the window`,
      resolution_method: 'price_feed',
      price: {
        provider: 'coinbase',
        product_id: 'BTC-USD',
        comparison: 'CLOSE_ABOVE',
        threshold,
        window_mode: 'any_time_before',
      },
    };
    await db.transaction(async (tx) => {
      const [claim] = await tx
        .insert(claims)
        .values({
          slug: await newSlug(async (slug) =>
            Boolean(
              (await tx.select().from(claims).where(eq(claims.slug, slug))).length,
            ),
          ),
          sourceTweetId: String(randomInt(1e12, 9e12)),
          summonTweetId: String(randomInt(1e12, 9e12)),
          sourceVersion: 'v1',
          authorXUserId: author,
          status: 'draft',
          contract,
          resolutionMethod: 'price_feed',
          deadlineAt: deadline,
          lockAt: new Date(created.getTime() + 15 * 60_000),
          createdAt: created,
        })
        .returning({ id: claims.id });
      await tx.insert(positions).values({
        claimId: claim!.id,
        xUserId: author,
        stance: 'agree',
        isAuthor: true,
      });
      if (!locked) return;
      await tx
        .update(claims)
        .set({
          status: 'locked',
          lockedSourceVersion: 'v1',
          lockedSourceHash: createHash('sha256')
            .update(`seed ${claim!.id}`)
            .digest('hex'),
          nextCheckAt: deadline,
        })
        .where(eq(claims.id, claim!.id));
      await tx
        .insert(settlementOutbox)
        .values(networks.map((network) => ({ claimId: claim!.id, network })));
    });
  }
  log('info', 'claims seeded', { event: 'seed.claims', count });
});
