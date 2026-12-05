// Re-judge a needs-info claim with today's normalizer (`npm run claim:recheck`): the author's post, read again,
// with the posts above it as context. Paid: the post reads, and one reply when `post` is set.
import { eq } from 'drizzle-orm';
import { claims } from '../db/schema.js';
import { amendClaim, type AmendResult } from '../lifecycle/claims.js';
import { readPost } from '../lifecycle/post-text.js';
import type { BotDeps } from './mentions.js';
import { postInThread } from './reply.js';

export async function recheckNeedsInfoClaim(
  bot: BotDeps,
  slug: string,
  now: Date,
  opts: { post: boolean },
): Promise<{ result: AmendResult; posted: string | null }> {
  const [claim] = await bot.db
    .select({
      author: claims.authorXUserId,
      status: claims.status,
      source: claims.sourceTweetId,
      summon: claims.summonTweetId,
    })
    .from(claims)
    .where(eq(claims.slug, slug))
    .limit(1);
  if (!claim) throw new Error(`no claim ${slug}`);
  if (claim.status !== 'needs_info')
    throw new Error(
      `claim ${slug} is ${claim.status}; only a needs-info claim is re-judged`,
    );

  // The author's own post, read again (its text is never stored), with the thread above it as context.
  const post = await bot.reader.readVersion(claim.source);
  const context: string[] = [];
  let parent = (await bot.x.getTweet(claim.source)).referenced_tweets?.find(
    (ref) => ref.type === 'replied_to',
  )?.id;
  for (let depth = 0; parent && depth < 3; depth++) {
    const above = await bot.x.getTweet(parent);
    context.unshift(above.text);
    parent = above.referenced_tweets?.find((ref) => ref.type === 'replied_to')?.id;
  }
  const result = await amendClaim(bot, {
    slug,
    authorId: claim.author,
    post: readPost(post.text, post.typedFrom, bot.botHandle),
    now,
    context,
  });
  if (!opts.post || !result.reply) return { result, posted: null };
  // A notice nobody asked for just now: STOP and the allowlist hold, and it joins the claim's thread (ADR 014).
  const outcome = await postInThread(bot, {
    inReplyTo: claim.summon,
    text: result.reply,
    authorId: claim.author,
    kind: 'notice',
    slug,
  });
  return { result, posted: 'posted' in outcome ? outcome.posted : null };
}
