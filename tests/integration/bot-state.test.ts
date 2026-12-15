// Spec 012 FR-1224/FR-1225, SC-1210: the bot's memory lives in Postgres. A restart on an empty disk answers no
// mention twice and keeps every STOP; the X login is sealed and refreshed once for every process.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import { type BotDeps, pollMentions } from '../../src/bot/mentions.js';
import type { Coinbase } from '../../src/feeds/coinbase.js';
import { importBotState } from '../../src/ingest/import.js';
import {
  type IngestState,
  readIngestFile,
  readIngestState,
  writeIngestState,
} from '../../src/ingest/state.js';
import { withBlockingLock } from '../../src/jobs/lock.js';
import { createMemorySourceReader } from '../../src/lifecycle/source-reader.js';
import { type LlmClient, LlmUnavailable } from '../../src/llm/client.js';
import { type Mention, PostNotSent, type XClient } from '../../src/x/client.js';
import {
  getValidAccessToken,
  readTokenFile,
  saveToken,
  tokenScopes,
} from '../../src/x/oauth.js';
import { setupTestDb, type TestDb } from './helpers.js';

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
const at = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
const emptyDir = async () => mkdtemp(join(tmpdir(), 'vaticeno-state-'));

const llm = {
  generate: async () => {
    throw new LlmUnavailable('model down');
  },
} as unknown as LlmClient;

const mention = (
  id: string,
  text: string,
  extra: Partial<Mention> = {},
): Mention => ({
  id,
  text,
  author_id: '200',
  conversation_id: id,
  ...extra,
});

// One bot process: its own `.state/` directory, the shared database, and the mentions X returns on every poll.
async function botProcess(
  mentions: Mention[],
  replies: string[],
  caps = { perAuthorPerHour: 3, perDay: 300 },
) {
  const x = {
    getMentionsPage: async () => ({
      data: [...mentions].reverse(),
      meta: { result_count: mentions.length },
    }),
    getTweet: async () => Promise.reject(new Error('404')),
    getConversation: async () => [],
  } as unknown as XClient;
  const statePath = join(await emptyDir(), 'ingest.json');
  const deps: BotDeps = {
    db: t.db,
    llm,
    coinbase: { productStatus: async () => 'online' } as unknown as Coinbase,
    normalizerModel: 'm',
    x,
    reader: createMemorySourceReader({}),
    botUserId: '1',
    botHandle: 'vaticeno',
    answerModel: 'm',
    fetchPage: async () => {
      throw new Error('no page reads expected');
    },
    postReply: async (to) => {
      replies.push(to);
      return { id: `r-${to}` };
    },
    allowAuthor: () => true,
    caps,
    statePath,
  };
  return deps;
}

describe('a restart on an empty disk', () => {
  test('answers no mention twice and keeps the cursor', async () => {
    const replies: string[] = [];
    const ping = mention('10', '@vaticeno ping');
    await pollMentions(await botProcess([ping], replies), NOW);
    assert.deepEqual(replies, ['10']);

    const restarted = await botProcess([ping], replies);
    await pollMentions(restarted, at(1));
    assert.deepEqual(replies, ['10'], 'no second reply after the restart');
    assert.equal(
      (await readIngestState(t.db, restarted.statePath)).mentions_since_id,
      '10',
    );
  });

  test('keeps a STOP in its thread', async () => {
    const replies: string[] = [];
    await pollMentions(
      await botProcess(
        [mention('20', '@vaticeno STOP', { conversation_id: 'c-stop' })],
        replies,
      ),
      NOW,
    );
    const later = mention('21', '@vaticeno ping', { conversation_id: 'c-stop' });
    await pollMentions(await botProcess([later], replies), at(1));
    assert.deepEqual(replies, ['20'], 'only the STOPPED reply');
    const [stop] = await t.sql`select conversation_id from mention_stops`;
    assert.equal(stop!.conversation_id, 'c-stop');
  });

  test('counts the daily reply cap from what was sent before it', async () => {
    const replies: string[] = [];
    const caps = { perAuthorPerHour: 3, perDay: 2 };
    await pollMentions(
      await botProcess(
        [
          mention('30', '@vaticeno ping', { author_id: '301' }),
          mention('31', '@vaticeno ping', { author_id: '302' }),
        ],
        replies,
        caps,
      ),
      NOW,
    );
    await pollMentions(
      await botProcess(
        [mention('32', '@vaticeno ping', { author_id: '303' })],
        replies,
        caps,
      ),
      at(1),
    );
    assert.deepEqual(replies, ['30', '31'], 'the third is past the cap');
  });

  test('a failing mention keeps its attempts and its next time', async () => {
    const replies: string[] = [];
    const down = mention('40', '@vaticeno down: BTC above 150k by 2026-12-31');
    await pollMentions(await botProcess([down], replies), NOW);
    const restarted = await botProcess([down], replies);
    await pollMentions(restarted, at(0.5)); // inside the first pause: not tried again
    const state = await readIngestState(t.db, restarted.statePath);
    assert.deepEqual(state.failing, {
      tweet_id: '40',
      attempts: 1,
      next_at: at(1).toISOString(),
    });
    await pollMentions(restarted, at(1));
    assert.equal(
      (await readIngestState(t.db, restarted.statePath)).failing?.attempts,
      2,
    );
  });

  test('a waiting quote keeps its attempts and its next time', async () => {
    const quote = {
      tweet_id: '50',
      author_id: '200',
      attempts: 2,
      next_at: at(30).toISOString(),
      topic: 'nba',
      conversation_id: 'c-50',
    };
    const state: IngestState = {
      replied_tweet_ids: [],
      reply_log: [],
      stopped_in: {},
      pending_quotes: [quote],
    };
    await writeIngestState(t.db, state, join(await emptyDir(), 'ingest.json'));
    const read = await readIngestState(t.db, join(await emptyDir(), 'ingest.json'));
    assert.deepEqual(read.pending_quotes, [quote]);
  });

  test('a replied id the state trimmed stays answered in the table', async () => {
    const path = join(await emptyDir(), 'ingest.json');
    const base = { reply_log: [], stopped_in: {}, pending_quotes: [] };
    await writeIngestState(t.db, { ...base, replied_tweet_ids: ['1', '2'] }, path);
    await writeIngestState(t.db, { ...base, replied_tweet_ids: ['2', '3'] }, path);
    const ids = await t.sql`select tweet_id from replied_mentions order by pos`;
    assert.deepEqual(
      ids.map((r) => r.tweet_id),
      ['1', '2', '3'],
    );
  });

  test('the mirror file equals the tables after a run, as the release before reads it', async () => {
    const replies: string[] = [];
    const deps = await botProcess(
      [
        mention('60', '@vaticeno ping'),
        mention('61', '@vaticeno STOP', {
          author_id: '601',
          conversation_id: 'c-61',
        }),
        mention('62', '@vaticeno down: BTC above 150k by 2026-12-31'),
      ],
      replies,
    );
    await pollMentions(deps, NOW);
    const file = await readIngestFile(deps.statePath!);
    assert.ok(file, 'the mirror was written');
    assert.deepEqual(file, await readIngestState(t.db, deps.statePath));
    assert.equal(file.failing?.tweet_id, '62');
  });
});

describe('moving the memory from the files', () => {
  const key = randomBytes(32);
  const fileState: IngestState = {
    mentions_since_id: '70',
    last_successful_poll_at: NOW.toISOString(),
    replied_tweet_ids: ['68', '69', '70'],
    reply_log: [{ author_id: '200', at: NOW.toISOString() }],
    stopped_in: { '201': 'c-1' },
    pending_quotes: [],
  };
  const fileToken = {
    access_token: 'a-file',
    refresh_token: 'r-file',
    expires_at: at(120).toISOString(),
    scope: 'tweet.read media.write',
  };

  async function stateFiles() {
    const dir = await emptyDir();
    const ingestPath = join(dir, 'ingest.json');
    const tokenPath = join(dir, 'x-oauth.json');
    await writeFile(ingestPath, JSON.stringify(fileState));
    await writeFile(tokenPath, JSON.stringify(fileToken));
    return { ingestPath, tokenPath };
  }

  test('an unreadable file with no table row stops the bot: it might hold a memory', async () => {
    const blocked = join(await emptyDir(), 'not-a-dir');
    await writeFile(blocked, 'a file where the folder should be');
    await assert.rejects(
      readIngestState(t.db, join(blocked, 'ingest.json')),
      /ENOTDIR/,
    );
  });

  test('a file with no table row stops the bot until it is imported', async () => {
    const { ingestPath, tokenPath } = await stateFiles();
    await assert.rejects(readIngestState(t.db, ingestPath), /state:import/);
    await assert.rejects(
      tokenScopes({ db: t.db, key, path: tokenPath }),
      /state:import/,
    );
  });

  test('the import copies both files once, keeps a memory already there, and --replace overwrites', async () => {
    const { ingestPath, tokenPath } = await stateFiles();
    assert.deepEqual(await importBotState(t.db, { key, ingestPath, tokenPath }), {
      ingest: 'imported',
      token: 'imported',
    });
    const read = await readIngestState(t.db, ingestPath);
    assert.deepEqual(read, { ...fileState, failing: undefined });
    assert.deepEqual(await tokenScopes({ db: t.db, key, path: tokenPath }), [
      'tweet.read',
      'media.write',
    ]);

    await writeFile(
      ingestPath,
      JSON.stringify({ ...fileState, mentions_since_id: '75' }),
    );
    assert.deepEqual(await importBotState(t.db, { key, ingestPath, tokenPath }), {
      ingest: 'kept',
      token: 'kept',
    });
    assert.deepEqual(
      await importBotState(t.db, { key, ingestPath, tokenPath, replace: true }),
      { ingest: 'replaced', token: 'replaced' },
    );
    assert.equal((await readIngestState(t.db, ingestPath)).mentions_since_id, '75');
  });

  test('--replace with a missing file leaves that part of the memory alone', async () => {
    const { ingestPath, tokenPath } = await stateFiles();
    await importBotState(t.db, { key, ingestPath, tokenPath });
    const none = join(await emptyDir(), 'missing.json');
    assert.deepEqual(
      await importBotState(t.db, {
        key,
        ingestPath: none,
        tokenPath: none,
        replace: true,
      }),
      { ingest: 'no file', token: 'no file' },
    );
    assert.equal((await readIngestState(t.db, none)).mentions_since_id, '70');
    assert.deepEqual(await tokenScopes({ db: t.db, key, path: none }), [
      'tweet.read',
      'media.write',
    ]);
  });

  test('files newer than the tables (a rollback ran) stop the bot until --replace', async () => {
    const { ingestPath, tokenPath } = await stateFiles();
    await importBotState(t.db, { key, ingestPath, tokenPath });
    // The older release polled and refreshed the login in the files only.
    await writeFile(
      ingestPath,
      JSON.stringify({ ...fileState, last_successful_poll_at: at(5).toISOString() }),
    );
    await writeFile(
      tokenPath,
      JSON.stringify({ ...fileToken, expires_at: at(240).toISOString() }),
    );
    await assert.rejects(readIngestState(t.db, ingestPath), /--replace/);
    await assert.rejects(
      tokenScopes({ db: t.db, key, path: tokenPath }),
      /--replace/,
    );
    await importBotState(t.db, { key, ingestPath, tokenPath, replace: true });
    assert.equal(
      (await readIngestState(t.db, ingestPath)).last_successful_poll_at,
      at(5).toISOString(),
    );
  });
});

const IngestEmpty: IngestState = {
  replied_tweet_ids: [],
  reply_log: [],
  stopped_in: {},
  pending_quotes: [],
};

describe('a backup or a post that fails', () => {
  test('a mirror that cannot be written alerts and never stops a reply', async () => {
    const replies: string[] = [];
    const deps = await botProcess([mention('80', '@vaticeno ping')], replies);
    await writeIngestState(t.db, IngestEmpty, deps.statePath); // the memory is in the tables already
    const blocked = join(await emptyDir(), 'not-a-dir');
    await writeFile(blocked, 'a file where the folder should be');
    deps.statePath = join(blocked, 'ingest.json');
    await pollMentions(deps, NOW);
    assert.deepEqual(replies, ['80']);
    assert.equal(
      (await readIngestState(t.db, deps.statePath)).mentions_since_id,
      '80',
    );
  });

  test('a reply that provably never left is tried again, not lost', async () => {
    const replies: string[] = [];
    const ping = mention('81', '@vaticeno ping');
    const deps = await botProcess([ping], replies);
    let down = true;
    deps.postReply = async (to) => {
      if (down) throw new PostNotSent(new Error('no usable login'));
      replies.push(to);
      return { id: `r-${to}` };
    };
    await pollMentions(deps, NOW);
    const state = await readIngestState(t.db, deps.statePath);
    assert.equal(state.replied_tweet_ids.includes('81'), false);
    assert.equal(state.mentions_since_id, undefined, 'the cursor waits before it');
    assert.equal(state.failing?.tweet_id, '81');
    down = false;
    await pollMentions(deps, at(1));
    assert.deepEqual(replies, ['81']);
  });
});

describe('the X login in Postgres', () => {
  const creds = {
    clientId: 'id',
    clientSecret: 'secret',
    redirectUri: 'http://x/cb',
  };
  const key = randomBytes(32);
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  async function savedLogin(expiresAt: string) {
    const path = join(await emptyDir(), 'x-oauth.json');
    await saveToken(
      { access_token: 'old', refresh_token: 'r0', expires_at: expiresAt },
      { db: t.db, key, path },
    );
    return path;
  }

  test('the row holds no token in clear, and the mirror file is the bot alone’s', async () => {
    const path = await savedLogin(at(120).toISOString());
    const [row] = await t.sql`select ciphertext, iv, auth_tag from x_token`;
    const stored = Buffer.concat([row!.ciphertext, row!.iv, row!.auth_tag]);
    assert.equal(stored.includes('old'), false);
    assert.equal(stored.includes('r0'), false);
    assert.equal((await stat(path)).mode & 0o777, 0o600);
  });

  test('a valid token takes no lock and makes no call', async () => {
    const path = await savedLogin(
      new Date(Date.now() + 2 * 3_600_000).toISOString(),
    );
    globalThis.fetch = (async () => {
      throw new Error('X must not be called');
    }) as unknown as typeof fetch;
    let locked = 0;
    const lock = async <T>(refresh: () => Promise<T>) => {
      locked++;
      return refresh();
    };
    assert.equal(
      await getValidAccessToken(creds, { db: t.db, key, path, lock }),
      'old',
    );
    assert.equal(locked, 0);
  });

  test('two processes refreshing at once make one X call, and both use the new token', async () => {
    const path = await savedLogin('2000-01-01T00:00:00Z');
    const spent: string[] = [];
    globalThis.fetch = (async (_url: string, init: { body: URLSearchParams }) => {
      spent.push(init.body.get('refresh_token')!);
      await new Promise((resolve) => setTimeout(resolve, 50));
      return new Response(
        JSON.stringify({
          access_token: 'new',
          refresh_token: 'r1',
          expires_in: 7200,
        }),
      );
    }) as unknown as typeof fetch;
    const lock = <T>(refresh: () => Promise<T>) =>
      withBlockingLock(t.locks, 'x-oauth-refresh', refresh);
    const otherPath = join(await emptyDir(), 'x.json'); // before both start, so they truly race
    const both = await Promise.all([
      getValidAccessToken(creds, { db: t.db, key, path, lock }),
      getValidAccessToken(creds, { db: t.db, key, path: otherPath, lock }),
    ]);
    assert.deepEqual(both, ['new', 'new']);
    assert.deepEqual(spent, ['r0'], 'the old refresh token is spent once');
    assert.equal(
      (await readTokenFile(path))?.refresh_token,
      'r1',
      'the mirror holds the new pair for a rollback',
    );
  });

  test('a wrong X_TOKEN_KEY fails loudly and never reaches X', async () => {
    const path = await savedLogin('2000-01-01T00:00:00Z');
    globalThis.fetch = (async () => {
      throw new Error('X must not be called');
    }) as unknown as typeof fetch;
    await assert.rejects(
      getValidAccessToken(creds, { db: t.db, key: randomBytes(32), path }),
      /wrong key/,
    );
    assert.equal(JSON.parse(await readFile(path, 'utf8')).refresh_token, 'r0');
  });

  test('a refreshed login the database cannot take is kept in the file, and posting stops loudly', async () => {
    const path = await savedLogin('2000-01-01T00:00:00Z');
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          access_token: 'new',
          refresh_token: 'r1',
          expires_in: 7200,
        }),
      )) as unknown as typeof fetch;
    await t.sql`alter table x_token add constraint x_token_refuse check (key_id = 0) not valid`;
    try {
      await assert.rejects(
        getValidAccessToken(creds, { db: t.db, key, path, lock: (f) => f() }),
        /only in the mirror file/,
      );
    } finally {
      await t.sql`alter table x_token drop constraint x_token_refuse`;
    }
    assert.equal(
      (await readTokenFile(path))?.refresh_token,
      'r1',
      'the new pair survives',
    );
    await assert.rejects(tokenScopes({ db: t.db, key, path }), /--replace/);
  });
});
