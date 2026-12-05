// Spec 010 class E (ADR 014): every reply the bot posts goes through one gate. An author who sent STOP gets no notice on
// any path, the audit never calls such a verdict owed, and a failed post is told apart: never sent, or may have landed.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import type { BotDeps } from '../../src/bot/mentions.js';
import { recheckNeedsInfoClaim } from '../../src/bot/recheck-claim.js';
import { postInThread } from '../../src/bot/reply.js';
import {
  deliverCorrections,
  deliverVerdicts,
  postLockReplies,
} from '../../src/bot/verdicts.js';
import { auditOwedWork } from '../../src/lifecycle/reconcile.js';
import { createMemorySourceReader } from '../../src/lifecycle/source-reader.js';
import type { LlmClient } from '../../src/llm/client.js';
import { PostNotSent, XApiError, type XClient } from '../../src/x/client.js';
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
const AUTHOR = '200';

function deps(post: BotDeps['postReply'] = async (to) => ({ id: `r-${to}` })) {
  const posts: string[] = [];
  const bot = {
    db: t.db,
    llm: {
      generateJson: async () => {
        throw new Error('no model call expected');
      },
    } as unknown as LlmClient,
    x: {
      getTweet: async (id: string) => ({
        id,
        text: 'vague moon',
        author_id: AUTHOR,
      }),
    } as unknown as XClient,
    reader: createMemorySourceReader({}),
    botUserId: '1',
    botHandle: 'vaticeno',
    postReply: async (to: string, text: string) => {
      posts.push(to);
      return post(to, text);
    },
    allowAuthor: () => true,
    caps: { perAuthorPerHour: 10, perDay: 300 },
  } as unknown as BotDeps;
  return { bot, posts };
}

const stop = () => t.sql`insert into opt_outs ${t.sql({ x_user_id: AUTHOR })}`;

async function finalVerdict() {
  const claim = await insertClaim(t.sql, 'resolving', { summon_tweet_id: '501' });
  const evidence = await insertEvidence(t.sql, claim.id);
  await t.sql`insert into resolutions ${t.sql({
    claim_id: claim.id,
    outcome: 'hit',
    decided_by: 'evidence',
    review_status: 'final',
    decided_at: '2027-01-02T11:00:00Z',
    deciding_evidence_id: evidence.id,
  })}`;
  await t.sql`update claims set status = 'resolved' where id = ${claim.id}`;
  return claim;
}

describe('STOP holds on every notice path (constitution IV)', () => {
  test('a verdict is withheld, and the audit does not call it owed', async () => {
    const claim = await finalVerdict();
    await stop();
    const { bot, posts } = deps();
    await deliverVerdicts(bot, NOW);
    assert.deepEqual(posts, []);
    const [row] =
      await t.sql`select verdict_reply_at, verdict_withheld from claims where id = ${claim.id}`;
    assert.ok(row!.verdict_reply_at, 'marked: never offered again');
    assert.equal(row!.verdict_withheld, 'stopped');
    const owed = await auditOwedWork(t.db, new Date(NOW.getTime() + 3 * 3_600_000));
    assert.deepEqual(owed.verdictsOwed, []);
  });

  test('a lock notice and a correction post nothing', async () => {
    const claim = await finalVerdict();
    await t.sql`update claims set verdict_reply_at = ${NOW.toISOString()}, verdict_reply_tweet_id = 'v1' where id = ${claim.id}`;
    await t.sql`insert into corrections ${t.sql({ claim_id: claim.id, from_outcome: 'hit', to_outcome: 'miss', reason: 'r', chain_reason: 2, decided_by: 'human' })}`;
    await stop();
    const { bot, posts } = deps();
    await postLockReplies(bot, [
      {
        slug: claim.slug,
        outcome: 'expired',
        reply: '[EXPIRED]',
        summonTweetId: '501',
        authorId: AUTHOR,
      },
    ]);
    await deliverCorrections(bot, NOW);
    assert.deepEqual(posts, []);
  });

  test('the hand recheck posts nothing to an author who sent STOP', async () => {
    const claim = await insertClaim(t.sql, 'needs_info', {
      needs_info_since: NOW.toISOString(),
      source_tweet_id: 'n0',
      summon_tweet_id: 'n0',
    });
    await stop();
    const { bot, posts } = deps();
    (bot as { reader: unknown }).reader = createMemorySourceReader({
      n0: { versionId: 'v1', text: 'vague moon' },
    });
    (bot.llm as { generateJson: unknown }).generateJson = async () => ({
      data: {
        is_prediction: true,
        x_rules_ok: true,
        contract: null,
        unclear: ['deadline'],
        unclear_explanation: 'No date given.',
        examples: [],
        self_confidence: 0.3,
      },
      costs: [],
    });
    const { posted } = await recheckNeedsInfoClaim(bot, claim.slug, NOW, {
      post: true,
    });
    assert.equal(posted, null);
    assert.deepEqual(posts, []);
  });
});

describe('the gate', () => {
  test('a posted reply joins the claim’s thread, with the ids the caller names', async () => {
    const claim = await insertClaim(t.sql, 'draft');
    const { bot } = deps();
    const outcome = await postInThread(bot, {
      inReplyTo: 'm1',
      text: 'hi',
      authorId: AUTHOR,
      kind: 'answer',
      slug: claim.slug,
      thread: ['m1'],
    });
    assert.deepEqual(outcome, { posted: 'r-m1' });
    const [row] =
      await t.sql`select thread_tweet_ids from claims where id = ${claim.id}`;
    assert.deepEqual([...row!.thread_tweet_ids].sort(), ['m1', 'r-m1']);
  });

  test('never sent and may-have-landed are told apart; the caller’s mark comes first', async () => {
    const order: string[] = [];
    const notSent = deps(async () => {
      order.push('post');
      throw new PostNotSent(new Error('no token'));
    }).bot;
    const mark = async () => {
      order.push('mark');
      return true;
    };
    const base = {
      inReplyTo: 'm1',
      text: 'hi',
      authorId: AUTHOR,
      kind: 'answer' as const,
      mark,
    };
    assert.deepEqual(await postInThread(notSent, base), { notSent: true });
    assert.deepEqual(order, ['mark', 'post']);
    const landed = deps(async () => {
      throw new XApiError(503, 'busy', null);
    }).bot;
    assert.deepEqual(await postInThread(landed, base), { uncertain: true });
  });

  test('an answer to someone who just tagged us is sent after STOP; a notice is not; the allowlist holds for both', async () => {
    await stop();
    const { bot } = deps();
    const reply = { inReplyTo: 'm1', text: 'hi', authorId: AUTHOR };
    assert.deepEqual(await postInThread(bot, { ...reply, kind: 'answer' }), {
      posted: 'r-m1',
    });
    assert.deepEqual(await postInThread(bot, { ...reply, kind: 'notice' }), {
      suppressed: 'stopped',
    });
    const closed = { ...bot, allowAuthor: () => false };
    assert.deepEqual(await postInThread(closed, { ...reply, kind: 'answer' }), {
      suppressed: 'allowlist',
    });
  });

  test('a mark that finds the work already done posts nothing', async () => {
    const { bot, posts } = deps();
    const outcome = await postInThread(bot, {
      inReplyTo: 'm1',
      text: 'hi',
      authorId: AUTHOR,
      kind: 'notice',
      mark: async () => false,
    });
    assert.deepEqual(outcome, { suppressed: 'already' });
    assert.deepEqual(posts, []);
  });
});
