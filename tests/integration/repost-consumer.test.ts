// Spec 012 US5 (T1220): the repost consumer on the pinned RabbitMQ 4.x. Each test declares its own copy of the queue
// set with short delays (the test-only setting), so a retry takes 300 ms instead of minutes.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import type { ConfirmChannel } from 'amqplib';
import type { ContentDeps } from '../../src/content/pool-run.js';
import {
  type CrashHook,
  startRepostConsumer,
  type Topology,
} from '../../src/content/repost-consumer.js';
import { toEnvelope } from '../../src/events/envelope.js';
import { connectRabbit } from '../../src/events/rabbit.js';
import { recordEvent } from '../../src/events/record.js';
import { events } from '../../src/db/schema.js';
import { eq } from 'drizzle-orm';
import { insertClaim, setupTestDb, type TestDb } from './helpers.js';

const RABBIT = process.env.RABBITMQ_URL ?? 'amqp://vaticeno:dev@localhost:5672';
const LISTED = '501';
const DELAY_MS = 300;
const NOW = new Date();

let t: TestDb;
let rabbit: Awaited<ReturnType<typeof connectRabbit>>;
let topology: Topology;
let prefix: string;
const consumers: Array<Awaited<ReturnType<typeof connectRabbit>>> = [];

before(async () => {
  t = await setupTestDb();
  rabbit = await connectRabbit(RABBIT);
});
after(async () => {
  await rabbit.close();
  await t.close();
});

// The production queue set (deploy/rabbitmq/definitions.json) under a fresh prefix, with DELAY_MS delays.
beforeEach(async () => {
  await t.truncateAll();
  prefix = `test-${randomUUID().slice(0, 8)}`;
  topology = {
    tasksExchange: `${prefix}.tasks`,
    retryExchange: `${prefix}.retry`,
    queue: `${prefix}.feed.post`,
    deadKey: 'feed.post.dead',
    delayKey: (attempt) => `delay.${attempt}`,
  };
  const ch = rabbit.channel;
  await ch.assertExchange(topology.tasksExchange, 'direct', { durable: true });
  await ch.assertExchange(topology.retryExchange, 'direct', { durable: true });
  await ch.assertQueue(topology.queue, {
    durable: true,
    arguments: {
      'x-queue-type': 'quorum',
      'x-delivery-limit': 3,
      'x-dead-letter-exchange': topology.retryExchange,
      'x-dead-letter-routing-key': 'delay.1',
      'x-dead-letter-strategy': 'at-least-once',
      'x-overflow': 'reject-publish',
    },
  });
  await ch.bindQueue(topology.queue, topology.tasksExchange, 'feed.post');
  for (let n = 1; n <= 4; n++) {
    await ch.assertQueue(`${prefix}.delay.${n}`, {
      durable: true,
      arguments: {
        'x-queue-type': 'quorum',
        'x-message-ttl': DELAY_MS,
        'x-dead-letter-exchange': topology.tasksExchange,
        'x-dead-letter-routing-key': 'feed.post',
        'x-dead-letter-strategy': 'at-least-once',
        'x-overflow': 'reject-publish',
      },
    });
    await ch.bindQueue(`${prefix}.delay.${n}`, topology.retryExchange, `delay.${n}`);
  }
  await ch.assertQueue(`${prefix}.dead`, {
    durable: true,
    arguments: { 'x-queue-type': 'quorum', 'x-delivery-limit': -1 },
  });
  await ch.bindQueue(`${prefix}.dead`, topology.tasksExchange, 'feed.post.dead');
});
afterEach(async () => {
  for (const c of consumers.splice(0)) await c.close().catch(() => {}); // a closed test channel is already gone
  const ch = rabbit.channel;
  for (const q of ['feed.post', 'delay.1', 'delay.2', 'delay.3', 'delay.4', 'dead'])
    await ch.deleteQueue(q === 'feed.post' ? topology.queue : `${prefix}.${q}`);
  await ch.deleteExchange(topology.tasksExchange);
  await ch.deleteExchange(topology.retryExchange);
});

// A listed author's verdict whose reply is out (unless told otherwise), and its task in the queue.
async function verdictTask(claim: Record<string, unknown> = {}) {
  const replyId = String(Math.floor(Math.random() * 1e12));
  const row = await insertClaim(t.sql, 'resolved', {
    author_x_user_id: LISTED,
    verdict_reply_at: new Date(NOW.getTime() - 3_600_000).toISOString(),
    verdict_reply_tweet_id: replyId,
    ...claim,
  });
  const { id } = await t.db.transaction((tx) =>
    recordEvent(
      tx,
      row.id,
      'claim.judged',
      {
        slug: row.slug,
        authorXUserId: LISTED,
        outcome: 'hit',
        decidedBy: 'evidence',
      },
      NOW,
    ),
  );
  const [event] = await t.db.select().from(events).where(eq(events.id, id));
  rabbit.channel.publish(
    topology.tasksExchange,
    'feed.post',
    Buffer.from(JSON.stringify(toEnvelope(event!))),
    { persistent: true, messageId: id, contentType: 'application/json' },
  );
  await rabbit.channel.waitForConfirms();
  return { taskId: id, claimId: row.id, replyId };
}

// `refused`: X refuses the repost (the feed records it, never retried). `broken`: the feed step itself throws,
// as a database outage would, and the task goes through the delays.
type Feed = { reposts: string[]; fail?: 'refused' | 'broken' };

async function consumer(feed: Feed, crash?: CrashHook) {
  const connection = await connectRabbit(RABBIT);
  consumers.push(connection);
  const content = {
    db: t.db,
    dryRun: false,
    dailyUsdCap: 100,
    get showAuthorIds() {
      if (feed.fail === 'broken') throw new Error('database down');
      return [LISTED];
    },
    repost: async (postId: string) => {
      feed.reposts.push(postId);
      if (feed.fail === 'refused') throw new Error('X said 403');
      return true;
    },
  } as unknown as ContentDeps;
  await startRepostConsumer(
    { db: t.db, content, topology, now: () => NOW, crash },
    connection.channel as ConfirmChannel,
  );
}

async function until(check: () => Promise<boolean>, what: string, ms = 20_000) {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

const attempt = async (taskId: string) =>
  (
    await t.sql<
      { attempts: number; dead_at: Date | null; last_error: string | null }[]
    >`
      select attempts, dead_at, last_error from task_attempts where task_id = ${taskId}`
  )[0];
const ledgered = async (taskId: string) =>
  (
    await t.sql`select 1 from processed_events where reader = 'repost:v1' and event_id = ${taskId}`
  ).length > 0;
const deadCount = async () =>
  (await rabbit.channel.checkQueue(`${prefix}.dead`)).messageCount;
const settle = () => new Promise((resolve) => setTimeout(resolve, DELAY_MS * 4));

describe('the repost consumer', () => {
  test('posts a listed verdict once and records the task as done', async () => {
    const { taskId } = await verdictTask();
    const feed = { reposts: [] };
    await consumer(feed);
    await until(() => ledgered(taskId), 'the ledger row');
    assert.equal(feed.reposts.length, 1);
    assert.equal((await attempt(taskId))?.attempts, 1);
  });

  test('five failed deliveries: exactly one task_attempts row, with dead_at, and the task in the dead queue', async () => {
    const { taskId } = await verdictTask();
    await consumer({ reposts: [], fail: 'broken' });
    await until(async () => (await deadCount()) === 1, 'the dead letter');
    const row = await attempt(taskId);
    assert.equal(row?.attempts, 5);
    assert.ok(row?.dead_at);
    assert.equal(
      (await t.sql`select count(*)::int as n from task_attempts`)[0]!.n,
      1,
    );
  });

  test('a recorded task whose consumer crashes before every ack is acked on the next delivery, never dead', async () => {
    const { taskId } = await verdictTask();
    const feed = { reposts: [] };
    await consumer(feed, (step) => {
      if (step === 'finished') throw new Error('killed before the ack');
    });
    await until(() => ledgered(taskId), 'the ledger row');
    await settle();
    assert.equal((await rabbit.channel.checkQueue(topology.queue)).messageCount, 0);
    assert.equal(await deadCount(), 0);
    assert.equal(
      (await attempt(taskId))?.attempts,
      1,
      'the redelivery of a finished task is not counted',
    );
    assert.equal(feed.reposts.length, 1);
  });

  test('killed between dead-lettering and acking: one record, a second physical copy allowed', async () => {
    const { taskId } = await verdictTask();
    let kills = 0;
    await consumer({ reposts: [], fail: 'broken' }, (step) => {
      if (step === 'dead_lettered' && kills++ === 0)
        throw new Error('killed before the ack');
    });
    await until(
      async () => (await deadCount()) >= 1 && kills > 1,
      'the dead letters',
    );
    await settle();
    assert.ok((await deadCount()) <= 2);
    assert.equal(
      (
        await t.sql`select count(*)::int as n from task_attempts where dead_at is not null`
      )[0]!.n,
      1,
    );
    assert.ok((await attempt(taskId))?.dead_at);
  });

  test('a consumer that crashes on every delivery still reaches the dead queue', async () => {
    const { taskId } = await verdictTask();
    await consumer({ reposts: [] }, (step) => {
      if (step === 'started') throw new Error('crash');
    });
    await until(async () => (await deadCount()) === 1, 'the dead letter', 30_000);
    const row = await attempt(taskId);
    assert.ok(row!.attempts > 5, 'every receipt counted');
    assert.ok(row?.dead_at);
  });

  test('a message read from the dead queue and requeued is kept', async () => {
    await verdictTask();
    await consumer({ reposts: [], fail: 'broken' });
    await until(async () => (await deadCount()) === 1, 'the dead letter');
    for (let i = 0; i < 25; i++) {
      const message = await rabbit.channel.get(`${prefix}.dead`);
      assert.ok(message, `still there after ${i} reads`);
      rabbit.channel.nack(message, false, true);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(await deadCount(), 1);
  });

  test('a reply withheld by STOP is skipped at once', async () => {
    const stopped = await verdictTask({ verdict_withheld: 'stopped' });
    const feed = { reposts: [] };
    await consumer(feed);
    await until(() => ledgered(stopped.taskId), 'the ledger row');
    assert.match(
      (await attempt(stopped.taskId))!.last_error!,
      /skipped: reply withheld/,
    );
    assert.equal((await attempt(stopped.taskId))?.attempts, 1, 'never retried');
    assert.equal(await deadCount(), 0);
    assert.equal(feed.reposts.length, 0);
  });

  test('a reply marked with no post id (being sent, or uncertain) is waited on, then skipped as uncertain', async () => {
    const { taskId } = await verdictTask({ verdict_reply_tweet_id: null });
    const feed = { reposts: [] };
    await consumer(feed);
    await until(() => ledgered(taskId), 'the ledger row');
    const row = await attempt(taskId);
    assert.equal(row?.attempts, 5, 'waited through every delay');
    assert.match(row!.last_error!, /skipped: reply uncertain/);
    assert.equal(await deadCount(), 0);
    assert.equal(feed.reposts.length, 0);
  });

  test('X refusing the repost is one try: the task ends skipped, never retried, never dead', async () => {
    const first = await verdictTask();
    const feed: Feed = { reposts: [], fail: 'refused' };
    await consumer(feed);
    await until(() => ledgered(first.taskId), 'the ledger row');
    const row = await attempt(first.taskId);
    assert.equal(row?.attempts, 1, 'never retried');
    assert.match(row!.last_error!, /skipped: repost failed/);
    assert.equal(feed.reposts.length, 1);
    assert.equal(await deadCount(), 0);
  });

  test('a verdict reply not posted yet: the task waits, then posts once the reply is out', async () => {
    const { taskId, claimId } = await verdictTask({
      verdict_reply_at: null,
      verdict_reply_tweet_id: null,
    });
    const feed = { reposts: [] };
    await consumer(feed);
    await until(
      async () => ((await attempt(taskId))?.attempts ?? 0) >= 2,
      'a second try',
    );
    await t.sql`update claims set verdict_reply_at = ${new Date(NOW.getTime() - 60_000).toISOString()},
      verdict_reply_tweet_id = 'r-late' where id = ${claimId}`;
    await until(() => ledgered(taskId), 'the ledger row');
    assert.deepEqual(feed.reposts, ['r-late']);
  });

  test('a reply that never comes ends skipped after the last delay, never dead', async () => {
    const { taskId } = await verdictTask({
      verdict_reply_at: null,
      verdict_reply_tweet_id: null,
    });
    await consumer({ reposts: [] });
    await until(() => ledgered(taskId), 'the ledger row');
    const row = await attempt(taskId);
    assert.equal(row?.attempts, 5);
    assert.equal(row?.dead_at, null);
    assert.match(row!.last_error!, /skipped: reply not posted/);
    assert.equal(await deadCount(), 0);
  });

  test('three consumers and ten tasks never pass the daily cap', async () => {
    const tasks: Array<{ taskId: string; claimId: string }> = [];
    for (let i = 0; i < 10; i++) tasks.push(await verdictTask());
    const feed = { reposts: [] };
    for (let i = 0; i < 3; i++) await consumer(feed);
    await until(async () => {
      const done = await Promise.all(tasks.map((task) => ledgered(task.taskId)));
      return done.every(Boolean);
    }, 'all ten done');
    assert.equal(feed.reposts.length, 1, 'one verdict repost a day');
  });

  test('tasks for claims A and B repost A, then B meets the cap; a newer listed verdict with no task is never taken', async () => {
    const a = await verdictTask();
    const b = await verdictTask({
      verdict_reply_at: new Date(NOW.getTime() - 7_200_000).toISOString(),
    });
    await insertClaim(t.sql, 'resolved', {
      author_x_user_id: LISTED,
      verdict_reply_at: new Date(NOW.getTime() - 60_000).toISOString(),
      verdict_reply_tweet_id: 'r-newest',
    });
    const feed = { reposts: [] };
    await consumer(feed);
    await until(
      async () => (await ledgered(a.taskId)) && (await ledgered(b.taskId)),
      'both done',
    );
    assert.deepEqual(feed.reposts, [a.replyId], 'its own claim, and one a day');
  });

  test('a task whose author was delisted, or whose reply is older than 7 days, is skipped with the reason', async () => {
    const delisted = await verdictTask({ author_x_user_id: '999' });
    const stale = await verdictTask({
      verdict_reply_at: new Date(NOW.getTime() - 8 * 86_400_000).toISOString(),
    });
    const feed = { reposts: [] };
    await consumer(feed);
    await until(
      async () =>
        (await ledgered(delisted.taskId)) && (await ledgered(stale.taskId)),
      'both done',
    );
    assert.match(
      (await attempt(delisted.taskId))!.last_error!,
      /skipped: author not listed/,
    );
    assert.match(
      (await attempt(stale.taskId))!.last_error!,
      /skipped: older than 7 days/,
    );
    assert.equal(feed.reposts.length, 0);
    assert.equal(await deadCount(), 0);
  });

  test('a crash after posting and before the ack does not post twice', async () => {
    const { taskId } = await verdictTask();
    const feed = { reposts: [] };
    let kills = 0;
    await consumer(feed, (step) => {
      if (step === 'posted' && kills++ === 0)
        throw new Error('killed after the post');
    });
    await until(() => ledgered(taskId), 'the ledger row');
    assert.equal(feed.reposts.length, 1);
    assert.equal((await attempt(taskId))?.attempts, 2);
  });
});
