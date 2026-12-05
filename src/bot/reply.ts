// The one gate every reply the bot posts goes through (spec 010, ADR 014): the allowlist, STOP for notices, the
// caller's own mark before the post, the post, and what a failure means. Callers keep their ledgers and caps.
import { eq, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { claims, optOuts } from '../db/schema.js';
import { alert, captureError } from '../observe.js';
import { PostNotSent, XApiError } from '../x/client.js';

export type ReplyDeps = {
  db: Db;
  postReply: (inReplyToTweetId: string, text: string) => Promise<{ id: string }>;
  allowAuthor: (authorId: string) => boolean;
};

// answer: a reply to someone who just tagged us — tagging resumes after STOP (constitution IV), so it is not checked.
// notice: anything else (lock, verdict, correction, recheck) — an author who sent STOP never gets one.
export type ReplyKind = 'answer' | 'notice';

export type ReplyOutcome =
  | { posted: string }
  | { suppressed: 'allowlist' | 'stopped' | 'already' }
  | { notSent: true } // PostNotSent: provably never left; the caller may undo its mark and try again
  | { uncertain: true }; // may have landed: never retried (INIT_SPEC §6.7)

export type Reply = {
  inReplyTo: string;
  text: string;
  authorId: string;
  kind: ReplyKind;
  // The caller's durable mark, written after the checks and before the post; false = already done, post nothing.
  mark?: () => Promise<boolean>;
  slug?: string; // the claim whose thread the reply joins
  thread?: readonly string[]; // more ids that join it with the reply (the mention it answers)
  label?: string; // the event prefix for alerts and errors: 'reply' (default), 'verdict', 'lock', 'correction'
};

export async function postInThread(
  deps: ReplyDeps,
  reply: Reply,
): Promise<ReplyOutcome> {
  const label = reply.label ?? 'reply';
  if (!deps.allowAuthor(reply.authorId)) return { suppressed: 'allowlist' };
  if (reply.kind === 'notice' && (await hasStopped(deps.db, reply.authorId)))
    return { suppressed: 'stopped' };
  if (reply.mark && !(await reply.mark())) return { suppressed: 'already' };
  let id: string;
  try {
    id = (await deps.postReply(reply.inReplyTo, reply.text)).id;
  } catch (error) {
    // The reply never left the machine (no usable token): the account is failing to post at all, so this is an
    // alert, not a log line. Anything else may have reached X.
    if (error instanceof PostNotSent) {
      alert(`${label}.not_sent`, { tweet_id: reply.inReplyTo, slug: reply.slug });
      captureError(error, { event: `${label}.not_sent`, tweet_id: reply.inReplyTo });
      return { notSent: true };
    }
    const detail = error instanceof XApiError ? { status: error.status } : {};
    captureError(error, {
      event: `${label}.failed`,
      tweet_id: reply.inReplyTo,
      ...detail,
    });
    return { uncertain: true };
  }
  if (reply.slug)
    await joinThread(deps.db, reply.slug, [id, ...(reply.thread ?? [])]);
  return { posted: id };
}

async function hasStopped(db: Db, authorId: string): Promise<boolean> {
  const rows = await db
    .select({ id: optOuts.xUserId })
    .from(optOuts)
    .where(eq(optOuts.xUserId, authorId))
    .limit(1);
  return rows.length > 0;
}

// The reply joins the claim's thread, as a set, so a reply under it arrives with the claim in hand however deep
// the thread is (the conversation root can be an older, unrelated post).
async function joinThread(db: Db, slug: string, ids: readonly string[]) {
  try {
    await db
      .update(claims)
      .set({
        threadTweetIds: sql`array(select distinct unnest(${claims.threadTweetIds} || array[${sql.join(
          ids.map((id) => sql`${id}`),
          sql`, `,
        )}]::text[]))`,
      })
      .where(eq(claims.slug, slug));
  } catch (error) {
    // Never thrown: the reply is already posted, and a throw here would replay it (INIT_SPEC §6.7).
    captureError(error, { event: 'thread.save_failed', slug });
  }
}
