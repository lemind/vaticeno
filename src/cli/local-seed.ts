// Synthetic claims for the local cluster (spec 012 T1236, T1242): `seed:claims` and `load:events` write them, each with
// its events, in its own transaction. Local databases only.
import { createHash, randomInt } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { CoreConfig } from '../config.js';
import { newSlug } from '../contract/slug.js';
import type { Db } from '../db/client.js';
import { claims, positions, settlementOutbox } from '../db/schema.js';
import { recordEvent } from '../events/record.js';
import { wagerNetworks } from '../wager/networks.js';

// This machine and the local cluster's own database services.
const LOCAL_HOSTS = new Set([
  'localhost',
  '127.0.0.1',
  '[::1]',
  'postgres',
  'pgbouncer',
]);
const AUTHORS = 20;
// The synthetic authors every seed is written by, so a command can tell seeds from anything else.
export const SEED_AUTHOR_IDS = Array.from({ length: AUTHORS }, (_, i) =>
  String(1000 + i),
);
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

export function assertLocalDatabase(url: string): void {
  const host = new URL(url).hostname;
  if (!LOCAL_HOSTS.has(host))
    throw new Error(`${host} is not a local database; seeds go to local ones only`);
}

// One settlement row per network on a locked claim, as src/lifecycle/lock.ts writes them.
export function settlementNetworks(config: CoreConfig): string[] {
  const keys = wagerNetworks(config).map((n) => n.key);
  return keys.length ? keys : ['84532'];
}

// A BTC price claim from one of 20 authors: a draft in its edit window, or locked and waiting on its deadline.
// `due`: locked with its deadline just passed, for `seeds:judge`; the resolver's next look is a day away, so it
// never fetches a real price for a seed.
export async function insertSeedClaim(
  db: Db,
  opts: {
    index: number;
    locked: boolean;
    networks: string[];
    now: number;
    due?: boolean;
  },
): Promise<string> {
  const { index, locked, networks, now, due = false } = opts;
  if (due && !locked) throw new Error('a due seed is a locked one');
  const created = new Date(
    now - (locked ? randomInt(due ? 2 : 1, 30) * DAY_MS : 5 * 60_000),
  );
  const deadline = new Date(
    due ? now - randomInt(1, 12) * HOUR_MS : now + randomInt(7, 180) * DAY_MS,
  );
  const threshold = 100_000 + 1_000 * randomInt(0, 100);
  const author = SEED_AUTHOR_IDS[index % AUTHORS]!;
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
  return db.transaction(async (tx) => {
    const slug = await newSlug(async (candidate) =>
      Boolean(
        (await tx.select().from(claims).where(eq(claims.slug, candidate))).length,
      ),
    );
    const sourceTweetId = String(randomInt(1e12, 9e12));
    const [claim] = await tx
      .insert(claims)
      .values({
        slug,
        sourceTweetId,
        summonTweetId: String(randomInt(1e12, 9e12)),
        sourceVersion: sourceTweetId, // unedited: the stub answers its lookup with this id as the only version
        authorXUserId: author,
        status: 'draft',
        contract,
        resolutionMethod: 'price_feed',
        deadlineAt: deadline,
        lockAt: new Date(created.getTime() + 15 * 60_000),
        createdAt: created,
      })
      .returning({ id: claims.id });
    const id = claim!.id;
    await tx
      .insert(positions)
      .values({ claimId: id, xUserId: author, stance: 'agree', isAuthor: true });
    await recordEvent(
      tx,
      id,
      'claim.recorded',
      {
        slug,
        authorXUserId: author,
        deadlineAt: deadline.toISOString(),
        sourceKind: 'price_feed',
      },
      created,
    );
    if (!locked) return id;
    const lockedAt = new Date(created.getTime() + 15 * 60_000);
    await tx
      .update(claims)
      .set({
        status: 'locked',
        lockedSourceVersion: sourceTweetId,
        lockedSourceHash: createHash('sha256').update(`seed ${id}`).digest('hex'),
        nextCheckAt: due ? new Date(now + DAY_MS) : deadline,
      })
      .where(eq(claims.id, id));
    await recordEvent(
      tx,
      id,
      'claim.locked',
      { slug, lockedAt: lockedAt.toISOString() },
      lockedAt,
    );
    await tx
      .insert(settlementOutbox)
      .values(networks.map((network) => ({ claimId: id, network })));
    return id;
  });
}
