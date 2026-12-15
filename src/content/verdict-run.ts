// The daily verdict repost (spec 005 FR-014b, constitution VI 2.10.0): one of our own verdict replies a day,
// reposted plainly, only for an author on FEED_SHOW_AUTHOR_IDS. Newest first, outcome-blind: misses go out too.
import {
  and,
  desc,
  eq,
  gte,
  inArray,
  isNotNull,
  notExists,
  type SQL,
  sql,
} from 'drizzle-orm';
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

// Every condition a verdict reply must meet, each named by what failing it means. Never a corrected verdict (the
// reply on X says what it was, 001 FR-035), never an author who sent STOP.
function repostConditions(
  deps: ContentDeps,
  shown: readonly string[],
  now: Date,
): { reason: string; met: SQL }[] {
  return [
    { reason: 'author not listed', met: inArray(claims.authorXUserId, [...shown]) },
    { reason: 'no reply id', met: isNotNull(claims.verdictReplyTweetId) },
    {
      reason: 'older than 7 days',
      met: gte(claims.verdictReplyAt, new Date(now.getTime() - WINDOW_MS)),
    },
    {
      reason: 'corrected',
      met: notExists(
        deps.db
          .select({ id: corrections.id })
          .from(corrections)
          .where(eq(corrections.claimId, claims.id)),
      ),
    },
    {
      reason: 'author opted out',
      met: notExists(
        deps.db
          .select({ id: optOuts.xUserId })
          .from(optOuts)
          .where(eq(optOuts.xUserId, claims.authorXUserId)),
      ),
    },
    {
      reason: 'already reposted',
      met: notExists(
        deps.db
          .select({ id: feedPosts.id })
          .from(feedPosts)
          .where(eq(feedPosts.sourcePostId, claims.verdictReplyTweetId)),
      ),
    },
  ];
}

// The daily run: the newest verdict reply meeting every condition, if any.
export async function runDailyVerdictRepost(
  deps: ContentDeps,
  now: Date,
): Promise<VerdictRunResult> {
  if (await overSpendCap(deps, now)) return { done: 'spend_cap' };
  const shown = deps.showAuthorIds ?? [];
  if (shown.length === 0) return { done: 'nothing_new' };
  const [pick] = await deps.db
    .select({ slug: claims.slug, replyId: claims.verdictReplyTweetId })
    .from(claims)
    .where(and(...repostConditions(deps, shown, now).map(({ met }) => met)))
    .orderBy(desc(claims.verdictReplyAt), desc(claims.slug))
    .limit(1);
  if (!pick?.replyId) return { done: 'nothing_new' }; // replyId is never null here; the check narrows its type
  return repostVerdict(deps, now, { slug: pick.slug, replyId: pick.replyId });
}

// A task (spec 012 T1256i, contracts/events.md "Task queue"): its own claim, under the daily run's conditions; the
// first it fails is the reason.
export async function runClaimVerdictRepost(
  deps: ContentDeps,
  now: Date,
  claimId: string,
): Promise<VerdictRunResult> {
  if (await overSpendCap(deps, now)) return { done: 'spend_cap' };
  const shown = deps.showAuthorIds ?? [];
  if (shown.length === 0)
    return { done: 'not_eligible', reason: 'author not listed' };
  const conditions = repostConditions(deps, shown, now);
  const firstFailed = sql<string | null>`case ${sql.join(
    conditions.map(
      ({ reason, met }) =>
        sql`when not coalesce(${met}, false) then ${reason}::text`,
    ),
    sql` `,
  )} end`;
  const [row] = await deps.db
    .select({
      slug: claims.slug,
      replyId: claims.verdictReplyTweetId,
      failed: firstFailed,
    })
    .from(claims)
    .where(eq(claims.id, claimId));
  if (!row) return { done: 'not_eligible', reason: 'no claim' };
  if (row.failed || !row.replyId)
    return { done: 'not_eligible', reason: row.failed ?? 'no reply id' };
  return repostVerdict(deps, now, { slug: row.slug, replyId: row.replyId });
}

// One repost, the same for both: dry run, or a reserved slot and one try.
async function repostVerdict(
  deps: ContentDeps,
  now: Date,
  pick: { slug: string; replyId: string },
): Promise<VerdictRunResult> {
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
