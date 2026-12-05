// Spec 010 class A (ADR 012): every path into the normalizer reads a post the same way. One X-shaped post — the
// reply prefix, our handle, a typed handle and a t.co link — must reach the model as the same text on all six paths.
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { type BotDeps, pollMentions } from '../../src/bot/mentions.js';
import { recheckNeedsInfoClaim } from '../../src/bot/recheck-claim.js';
import type { Proposal } from '../../src/contract/proposal.js';
import type { Coinbase } from '../../src/feeds/coinbase.js';
import { lockDueDrafts } from '../../src/lifecycle/lock.js';
import { createMemorySourceReader } from '../../src/lifecycle/source-reader.js';
import type { LlmClient } from '../../src/llm/client.js';
import type { Mention, XClient } from '../../src/x/client.js';
import { setupTestDb, type TestDb, VALID_CONTRACT } from './helpers.js';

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

const NOW = new Date('2026-09-30T12:00:00Z');
const ME = '200';
const CAROL = '300';
// What the author typed after X's prefix, and what the model must read of it.
const TYPED = '@vaticeno @bob says BTC above 150k by 2026-12-31 https://t.co/AbC123';
const PREFIX = '@carol ';
const EXPECTED = '@bob says BTC above 150k by 2026-12-31';

function harness(
  posts: Record<
    string,
    { versionId: string; text: string; typedFrom?: number }
  > = {},
) {
  const read: string[] = [];
  const replies: Array<{ to: string; text: string }> = [];
  let polls: Mention[][] = [];
  let poll = 0;
  const llm = {
    mode: 'replay',
    generateJson: async ({
      input,
      instructionVersion,
    }: {
      input: string;
      instructionVersion: string;
    }) => {
      if (!instructionVersion.startsWith('normalize'))
        throw new Error(`unexpected model call ${instructionVersion}`);
      const { text } = JSON.parse(input) as { text: string };
      read.push(text);
      const data: Proposal = text.startsWith('vague')
        ? {
            is_prediction: true,
            x_rules_ok: true,
            contract: null,
            unclear: ['deadline'],
            unclear_explanation: 'No date given.',
            examples: [],
            self_confidence: 0.3,
          }
        : {
            is_prediction: true,
            x_rules_ok: true,
            contract: VALID_CONTRACT as Proposal['contract'],
            unclear: [],
            unclear_explanation: '',
            examples: [],
            self_confidence: 0.8,
          };
      return { data, costs: [] };
    },
  } as unknown as LlmClient;
  const threadPosts: Record<
    string,
    { id: string; text: string; author_id: string }
  > = {
    'carol-post': { id: 'carol-post', text: 'what do you think?', author_id: CAROL },
  };
  const x = {
    getMentionsPage: async () => ({
      data: [...(polls[poll++] ?? [])].reverse(),
      meta: { result_count: 0 },
    }),
    getTweet: async (id: string) =>
      threadPosts[id] ??
      (posts[id]
        ? { id, text: posts[id]!.text, author_id: ME }
        : Promise.reject(new Error('404'))),
    getConversation: async () => [],
    getUserByUsername: async (username: string) => ({ id: '777', username }),
  } as unknown as XClient;
  const reader = createMemorySourceReader(posts);
  return {
    read,
    replies,
    reader,
    setPolls: (p: Mention[][]) => {
      polls = p;
      poll = 0;
    },
    deps: async (): Promise<BotDeps> => ({
      db: t.db,
      llm,
      coinbase: { productStatus: async () => 'online' } as unknown as Coinbase,
      normalizerModel: 'm',
      answerModel: 'm',
      x,
      reader,
      botUserId: '1',
      botHandle: 'vaticeno',
      fetchPage: async () => {
        throw new Error('no page reads on these paths');
      },
      postReply: async (to, text) => {
        replies.push({ to, text });
        return { id: `r-${to}` };
      },
      allowAuthor: () => true,
      caps: { perAuthorPerHour: 10, perDay: 300 },
      statePath: join(
        await mkdtemp(join(tmpdir(), 'vaticeno-reading-')),
        'ingest.json',
      ),
    }),
  };
}

const asReply = (
  id: string,
  text: string,
  extra: Partial<Mention> = {},
): Mention => ({
  id,
  text,
  author_id: ME,
  conversation_id: 'conv',
  referenced_tweets: [{ type: 'replied_to', id: 'carol-post' }],
  in_reply_to_user_id: CAROL,
  display_text_range: [PREFIX.length, (PREFIX + text).length],
  ...extra,
});

describe('one reading of a post on every path into the model (ADR 012)', () => {
  test('a new claim in the mention', async () => {
    const h = harness();
    const deps = await h.deps();
    h.setPolls([[asReply('m1', PREFIX + TYPED)]]);
    await pollMentions(deps, NOW);
    assert.equal(h.read[0], EXPECTED);
  });

  test('"this" under your own post records that post', async () => {
    const h = harness({
      own: { versionId: 'own', text: PREFIX + TYPED, typedFrom: PREFIX.length },
    });
    const deps = await h.deps();
    h.setPolls([
      [
        {
          id: 'm2',
          text: '@vaticeno this',
          author_id: ME,
          conversation_id: 'conv',
          referenced_tweets: [{ type: 'replied_to', id: 'own' }],
          in_reply_to_user_id: ME,
        },
      ],
    ]);
    await pollMentions(deps, NOW);
    assert.equal(h.read[0], EXPECTED);
  });

  test('a mention edited before the poll is read at its current version', async () => {
    const h = harness({
      e0: { versionId: 'e1', text: PREFIX + TYPED, typedFrom: PREFIX.length },
    });
    const deps = await h.deps();
    h.setPolls([
      [
        asReply('e0', PREFIX + '@vaticeno old words', {
          edit_history_tweet_ids: ['e0', 'e1'],
        }),
      ],
    ]);
    await pollMentions(deps, NOW);
    assert.equal(h.read[0], EXPECTED);
  });

  test('a fix under the bot’s answer keeps the handles the author typed', async () => {
    const h = harness({ f0: { versionId: 'f0', text: '@vaticeno vague moon' } });
    const deps = await h.deps();
    const summon: Mention = {
      id: 'f0',
      text: '@vaticeno vague moon',
      author_id: ME,
      conversation_id: 'f0',
    };
    // Under our answer X puts our handle in front; the author typed the rest.
    const fix: Mention = {
      id: 'f1',
      text: `@vaticeno ${TYPED}`,
      author_id: ME,
      conversation_id: 'f0',
      referenced_tweets: [{ type: 'replied_to', id: 'r-f0' }],
      in_reply_to_user_id: '1',
      display_text_range: ['@vaticeno '.length, `@vaticeno ${TYPED}`.length],
    };
    h.setPolls([[summon], [fix]]);
    await pollMentions(deps, NOW);
    await pollMentions(deps, new Date(NOW.getTime() + 60_000));
    assert.equal(h.read.at(-1), EXPECTED);
    const [claim] = await t.sql`select status from claims`;
    assert.equal(claim!.status, 'draft', 'the fix recorded the claim');
  });

  test('an edit found at lock is read like the original', async () => {
    const h = harness();
    const deps = await h.deps();
    h.setPolls([
      [
        {
          id: 'L0',
          text: '@vaticeno BTC above 150k by 2026-12-31',
          author_id: ME,
          conversation_id: 'L0',
        },
      ],
    ]);
    await pollMentions(deps, NOW);
    h.reader.edit('L0', {
      versionId: 'L1',
      text: PREFIX + TYPED,
      typedFrom: PREFIX.length,
    });
    const results = await lockDueDrafts(deps, new Date(NOW.getTime() + 16 * 60_000));
    assert.equal(results[0]!.outcome, 'amended');
    assert.equal(h.read.at(-1), EXPECTED);
  });

  test('the hand recheck of a needs-info claim reads the post the same way', async () => {
    const h = harness({ n0: { versionId: 'n0', text: '@vaticeno vague moon' } });
    const deps = await h.deps();
    h.setPolls([
      [
        {
          id: 'n0',
          text: '@vaticeno vague moon',
          author_id: ME,
          conversation_id: 'n0',
        },
      ],
    ]);
    await pollMentions(deps, NOW);
    const [claim] = await t.sql`select slug from claims`;
    h.reader.edit('n0', {
      versionId: 'n1',
      text: PREFIX + TYPED,
      typedFrom: PREFIX.length,
    });
    await recheckNeedsInfoClaim(
      deps,
      claim!.slug,
      new Date(NOW.getTime() + 60_000),
      { post: false },
    );
    assert.equal(h.read.at(-1), EXPECTED);
  });
});
