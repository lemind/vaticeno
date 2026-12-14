// The daily verdict repost (spec 005 FR-014b, constitution VI 2.10.0): one of our own verdict replies a day,
// reposted plainly, only for an author on FEED_SHOW_AUTHOR_IDS. Newest first, outcome-blind: misses go out too.
import { and, desc, eq, gte, inArray, isNotNull, notExists, sql } from 'drizzle-orm';
import { claims, corrections, feedPosts, optOuts } from '../db/schema.js';
import { log } from '../log.js';
import { captureError, errorText } from '../observe.js';
import { X_REPOST_USD } from '../x/prices.js';
import type { ContentDeps } from './pool-run.js';
import { markPosted, recordPostFailure, reserveSlot, utcDay } from './slots.js';
import { overSpendCap, recordFeedPost } from './spend.js';

export type VerdictRunResult =
  | { done: 'spend_cap' | 'nothing_new' | 'cap_reached' }
  | { done: 'not_eligible'; reason: string }
  | { done: 'failed'; error: string }
  | { done: 'logged' | 'posted'; slug: string };

// A verdict older than this is old news: it is never reposted.
const WINDOW_MS = 7 * 86_400_000;

// Every condition a verdict reply must meet, named by what failing it means. Never a corrected verdict (the
// reply on X says what it was, 001 FR-035), never an author who sent STOP.
function repostConditions(deps: ContentDeps, shown: readonly string[], now: Date) {
  return {
    'author not listed': inArray(claims.authorXUserId, [...shown]),
    'no reply id': isNotNull(claims.verdictReplyTweetId),
    'older than 7 days': gte(
      claims.verdictReplyAt,
      new Date(now.getTime() - WINDOW_MS),
    ),
    corrected: notExists(
      deps.db
        .select({ id: corrections.id })
        .from(corrections)
        .where(eq(corrections.claimId, claims.id)),
    ),
    'author opted out': notExists(
      deps.db
        .select({ id: optOuts.xUserId })
        .from(optOuts)
        .where(eq(optOuts.xUserId, claims.authorXUserId)),
    ),
    'already reposted': notExists(
      deps.db
        .select({ id: feedPosts.id })
        .from(feedPosts)
        .where(eq(feedPosts.sourcePostId, claims.verdictReplyTweetId)),
    ),
  };
}

type Pick = { slug: string; replyId: string | null };

// The daily run: the newest verdict meeting every condition.
async function newestEligible(
  deps: ContentDeps,
  shown: readonly string[],
  now: Date,
) {
  const [pick] = await deps.db
    .select({ slug: claims.slug, replyId: claims.verdictReplyTweetId })
    .from(claims)
    .where(and(...Object.values(repostConditions(deps, shown, now))))
    .orderBy(desc(claims.verdictReplyAt), desc(claims.slug))
    .limit(1);
  return pick;
}

// A task (spec 012 T1256i): its own claim, under the same conditions; the first it fails is the reason.
async function claimEligible(
  deps: ContentDeps,
  shown: readonly string[],
  now: Date,
  claimId: string,
): Promise<Pick | { reason: string }> {
  const conditions = Object.entries(repostConditions(deps, shown, now));
  const [row] = await deps.db
    .select({
      slug: claims.slug,
      replyId: claims.verdictReplyTweetId,
      ...Object.fromEntries(
        conditions.map(([, met], i) => [
          `c${i}`,
          sql<boolean>`coalesce(${met}, false)`,
        ]),
      ),
    })
    .from(claims)
    .where(eq(claims.id, claimId));
  if (!row) return { reason: 'no claim' };
  const failed = conditions.find(
    (_, i) => !(row as Record<string, unknown>)[`c${i}`],
  );
  return failed ? { reason: failed[0] } : row;
}

// The daily verdict repost, or with `claimId` that claim's task (contracts/events.md "Task queue").
export async function runVerdictRepost(
  deps: ContentDeps,
  now: Date,
  claimId?: string,
): Promise<VerdictRunResult> {
  if (await overSpendCap(deps, now)) return { done: 'spend_cap' };
  const shown = deps.showAuthorIds ?? [];
  if (shown.length === 0)
    return claimId
      ? { done: 'not_eligible', reason: 'author not listed' }
      : { done: 'nothing_new' };
  let pick: Pick | undefined;
  if (claimId) {
    const found = await claimEligible(deps, shown, now, claimId);
    if ('reason' in found) return { done: 'not_eligible', reason: found.reason };
    pick = found;
  } else pick = await newestEligible(deps, shown, now);
  if (!pick?.replyId) return { done: 'nothing_new' }; // replyId is never null here; the check narrows its type

  if (deps.dryRun) {
    log('info', 'feed dry run: would repost a verdict', {
      event: 'feed.dry_run_verdict',
      slug: pick.slug,
      post_id: pick.replyId,
    });
    return { done: 'logged', slug: pick.slug };
  }

  // Reserved before posting, never retried (INIT_SPEC §6.7); the receipt slot is one a day.
  const slot = await reserveSlot(deps.db, {
    kind: 'receipt',
    day: utcDay(now),
    sourcePostId: pick.replyId,
  });
  if (!slot) return { done: 'cap_reached' };
  try {
    await deps.repost(pick.replyId);
  } catch (error) {
    await recordPostFailure(deps.db, slot.id, error);
    captureError(error, { event: 'feed.verdict_failed', slug: pick.slug });
    return { done: 'failed', error: errorText(error) };
  }
  await markPosted(deps.db, slot.id, null);
  await recordFeedPost(deps, X_REPOST_USD);
  log('info', 'verdict reposted', {
    event: 'feed.verdict_posted',
    slug: pick.slug,
    post_id: pick.replyId,
  });
  return { done: 'posted', slug: pick.slug };
}
