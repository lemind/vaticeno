// Page caching (spec 012 FR-1212, research R6, contracts/http-and-cli.md). A claim page's key carries the claim
// row's `row_version`, so a write to the claim row is fresh on the next request (other tables: within 30 s); an
// author page lives 30 s, or less when the invalidator drops it.
import { eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { claims } from '../db/schema.js';
import type { Cache } from './redis.js';

export const PAGE_TTL_SECONDS = 30;

export const authorPageKey = (xUserId: string) => `page:author:${xUserId}`;

export type CachedPage = { page: string | null; cache: 'hit' | 'miss' };

// A page from the cache, or rendered and stored. "Not found" is never cached: the next request renders again.
export async function cachedPage(
  cache: Cache,
  key: string,
  render: () => Promise<string | null>,
): Promise<CachedPage> {
  const stored = await cache.get(key);
  if (stored !== null) return { page: stored, cache: 'hit' };
  const page = await render();
  if (page !== null) await cache.set(key, page, PAGE_TTL_SECONDS);
  return { page, cache: 'miss' };
}

// The claim page's key, or null when there is no such claim. One indexed row, far cheaper than the page.
export async function claimPageKey(db: Db, slug: string): Promise<string | null> {
  const [row] = await db
    .select({ version: claims.rowVersion })
    .from(claims)
    .where(eq(claims.slug, slug));
  return row ? `page:claim:${slug}:${row.version}` : null;
}
