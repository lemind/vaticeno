// Spec 012 US1 (T1212): every event reaches each broker it belongs to, against the compose `test` brokers. Kafka gets
// every event; RabbitMQ only a listed author's verdict; a broker that fails holds up only itself.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, beforeEach, describe, test } from 'node:test';
import type { KafkaJS } from '@confluentinc/kafka-javascript';
import type { ConfirmChannel } from 'amqplib';
import { createKafka, consumeLog, kafkaSink } from '../../src/events/kafka.js';
import {
  type BrokerSink,
  publishBatch,
  runPublisher,
} from '../../src/events/publisher.js';
import {
  connectRabbit,
  FEED_POST,
  rabbitSink,
  TASKS_EXCHANGE,
} from '../../src/events/rabbit.js';
import { recordEvent } from '../../src/events/record.js';
import { insertClaim, setupTestDb, type TestDb } from './helpers.js';

const KAFKA = (process.env.KAFKA_BROKERS ?? 'localhost:9092').split(',');
const RABBIT = process.env.RABBITMQ_URL ?? 'amqp://vaticeno:dev@localhost:5672';
const LISTED = '501';

let t: TestDb;
let kafka: KafkaJS.Kafka;
let topic: string;
let rabbit: Awaited<ReturnType<typeof connectRabbit>>;
before(async () => {
  t = await setupTestDb();
  kafka = createKafka(KAFKA, 'vaticeno-test');
  topic = `claim-events-test-${randomUUID().slice(0, 8)}`;
  const admin = kafka.admin();
  await admin.connect();
  await admin.createTopics({ topics: [{ topic, numPartitions: 6 }] });
  await admin.disconnect();
  rabbit = await connectRabbit(RABBIT);
});
after(async () => {
  await rabbit.close();
  const admin = kafka.admin();
  await admin.connect();
  await admin.deleteTopics({ topics: [topic] });
  await admin.disconnect();
  await t.close();
});
beforeEach(async () => {
  await t.truncateAll();
  await rabbit.channel.purgeQueue(FEED_POST);
});

async function judged(author: string) {
  const claim = await insertClaim(t.sql, 'resolved', { author_x_user_id: author });
  return t.db.transaction(async (tx) => {
    await recordEvent(
      tx,
      claim.id,
      'claim.recorded',
      {
        slug: claim.slug,
        authorXUserId: author,
        deadlineAt: null,
        sourceKind: null,
      },
      new Date(),
    );
    const verdict = await recordEvent(
      tx,
      claim.id,
      'claim.judged',
      {
        slug: claim.slug,
        authorXUserId: author,
        outcome: 'hit',
        decidedBy: 'evidence',
      },
      new Date(),
    );
    return { claimId: claim.id, verdictId: verdict.id };
  });
}

const deliveries = async (broker: string) =>
  Object.fromEntries(
    (
      await t.sql<{ event_id: string; status: string }[]>`
        select event_id, status from event_deliveries where broker = ${broker}`
    ).map((r) => [r.event_id, r.status]),
  );
const pending = async (broker: string) =>
  (
    await t.sql`select count(*)::int as n from event_pending where broker = ${broker}`
  )[0]!.n;

// Reads the test topic from the start until `count` events are back, as a new reader group would.
// `claimId`: count only that claim's events (the topic is shared by the tests of this file).
async function readTopic(count: number, claimId?: string) {
  const seen: Array<{ claimId: string; seq: number; id: string }> = [];
  let done!: () => void;
  const enough = new Promise<void>((resolve) => (done = resolve));
  const consumer = await consumeLog(
    kafka,
    { groupId: `test-${randomUUID()}`, topic },
    async (message) => {
      const event = JSON.parse(message.value) as {
        claimId: string;
        seq: number;
        id: string;
      };
      assert.equal(message.eventId, event.id, 'the event-id header names the event');
      if (claimId && event.claimId !== claimId) return;
      seen.push(event);
      if (seen.length >= count) done();
    },
  );
  await Promise.race([
    enough,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error('topic read timed out')), 60_000),
    ),
  ]);
  await consumer.disconnect();
  return seen;
}

function seqsByClaim(events: Array<{ claimId: string; seq: number }>) {
  const byClaim = new Map<string, number[]>();
  for (const e of events)
    byClaim.set(e.claimId, [...(byClaim.get(e.claimId) ?? []), e.seq]);
  return byClaim;
}

describe('the publisher', () => {
  test('every event goes to Kafka, each claim in its order', async () => {
    for (const author of ['601', '602', '603']) await judged(author);
    const sink = await kafkaSink(kafka, topic);
    try {
      assert.equal(await publishBatch(t.db, sink), 6);
    } finally {
      await sink.close();
    }
    assert.equal(await pending('kafka'), 0);
    assert.deepEqual(
      new Set(Object.values(await deliveries('kafka'))),
      new Set(['delivered']),
    );
    for (const seqs of seqsByClaim(await readTopic(6)).values())
      assert.deepEqual(seqs, [1, 2]);
  });

  test('a reader effect that throws once is applied on the redelivery: the offset is committed after it', async () => {
    const { verdictId } = await judged('611');
    const sink = await kafkaSink(kafka, topic);
    try {
      await publishBatch(t.db, sink);
    } finally {
      await sink.close();
    }
    let tries = 0;
    let applied!: () => void;
    const effect = new Promise<void>((resolve) => (applied = resolve));
    const consumer = await consumeLog(
      kafka,
      { groupId: `test-${randomUUID()}`, topic },
      async (message) => {
        if (message.eventId !== verdictId) return;
        if (++tries === 1) throw new Error('the effect failed once');
        applied();
      },
    );
    try {
      await Promise.race([
        effect,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('never redelivered')), 60_000),
        ),
      ]);
    } finally {
      await consumer.disconnect();
    }
    assert.equal(tries, 2, 'read again after the throw, then applied once');
  });

  test("only a listed author's verdict goes to RabbitMQ; every other event is not applicable there", async () => {
    const listed = await judged(LISTED);
    const other = await judged('502');
    assert.equal(
      await publishBatch(t.db, rabbitSink(rabbit.channel, new Set([LISTED]))),
      4,
    );
    const status = await deliveries('rabbitmq');
    assert.equal(status[listed.verdictId], 'delivered');
    assert.equal(status[other.verdictId], 'not_applicable');
    assert.equal(Object.values(status).filter((s) => s === 'delivered').length, 1);
    const message = await rabbit.channel.get(FEED_POST, { noAck: true });
    assert.ok(message, 'one task in the queue');
    assert.equal(message.properties.messageId, listed.verdictId);
    assert.equal(await rabbit.channel.get(FEED_POST, { noAck: true }), false);
  });

  test('a backfilled verdict of a listed author is history, never a task', async () => {
    const claim = await insertClaim(t.sql, 'resolved', { author_x_user_id: LISTED });
    const verdict = await t.db.transaction((tx) =>
      recordEvent(
        tx,
        claim.id,
        'claim.judged',
        {
          slug: claim.slug,
          authorXUserId: LISTED,
          outcome: 'hit',
          decidedBy: 'evidence',
          backfilled: true,
        },
        new Date(),
      ),
    );
    await publishBatch(t.db, rabbitSink(rabbit.channel, new Set([LISTED])));
    assert.equal((await deliveries('rabbitmq'))[verdict.id], 'not_applicable');
    assert.equal(await rabbit.channel.get(FEED_POST, { noAck: true }), false);
  });

  test('Kafka down: RabbitMQ is still delivered, and Kafka catches up in order', async () => {
    const { claimId } = await judged(LISTED);
    const real = await kafkaSink(kafka, topic);
    let down = true;
    const flaky: BrokerSink = {
      broker: 'kafka',
      send: (batch) =>
        down ? Promise.reject(new Error('kafka down')) : real.send(batch),
    };
    try {
      await assert.rejects(publishBatch(t.db, flaky), /kafka down/);
      assert.equal(
        await publishBatch(t.db, rabbitSink(rabbit.channel, new Set([LISTED]))),
        2,
      );
      assert.equal(await pending('kafka'), 2, 'nothing marked while Kafka is down');
      down = false;
      assert.equal(await publishBatch(t.db, flaky), 2);
    } finally {
      await real.close();
    }
    const read = await readTopic(2, claimId);
    assert.deepEqual(
      read.map((e) => e.seq),
      [1, 2],
    );
  });

  test('an unroutable task is not marked delivered, and the pass fails so the loop backs off', async () => {
    const { verdictId } = await judged(LISTED);
    const channel: ConfirmChannel = rabbit.channel;
    await channel.unbindQueue(FEED_POST, TASKS_EXCHANGE, FEED_POST);
    try {
      await assert.rejects(
        publishBatch(t.db, rabbitSink(channel, new Set([LISTED]))),
        /1 events refused by rabbitmq/,
      );
    } finally {
      await channel.bindQueue(FEED_POST, TASKS_EXCHANGE, FEED_POST);
    }
    assert.equal((await deliveries('rabbitmq'))[verdictId], undefined);
    assert.equal(
      await pending('rabbitmq'),
      1,
      'the verdict stays pending, sent again next pass',
    );
  });

  test('a channel the broker closes alone settles the handle, so the sink connects again', async () => {
    const own = await connectRabbit(RABBIT);
    // A 404 closes only the channel; the connection stays open until the handle is closed.
    await assert.rejects(own.channel.checkExchange('vaticeno.no-such-exchange'));
    await own.closed;
    await own.close();
  });

  test('an event committed after a later one (pos 10 after pos 11) is still sent', async () => {
    const first = await insertClaim(t.sql, 'locked');
    const second = await insertClaim(t.sql, 'locked');
    const sent: string[] = [];
    const sink: BrokerSink = {
      broker: 'kafka',
      send: async (batch) => {
        sent.push(...batch.map((e) => e.claimId));
        return new Map(batch.map((e) => [e.id, 'delivered' as const]));
      },
    };
    const locked = (slug: string) => ({ slug, lockedAt: new Date().toISOString() });
    let release!: () => void;
    const hold = new Promise<void>((resolve) => (release = resolve));
    let inserted!: () => void;
    const insertedA = new Promise<void>((resolve) => (inserted = resolve));
    const a = t.db.transaction(async (tx) => {
      await recordEvent(
        tx,
        first.id,
        'claim.locked',
        locked(first.slug),
        new Date(),
      ); // the lower pos
      inserted();
      await hold; // committed only after B
    });
    await insertedA;
    await t.db.transaction((tx) =>
      recordEvent(tx, second.id, 'claim.locked', locked(second.slug), new Date()),
    );
    await publishBatch(t.db, sink);
    assert.deepEqual(sent, [second.id], 'B is visible first');
    release();
    await a;
    await publishBatch(t.db, sink);
    assert.deepEqual(sent, [second.id, first.id], 'A is not skipped');
  });

  test('a second publisher beside the first waits on the lock while the first is mid-send', async () => {
    await judged('601');
    const calls = { first: 0, second: 0 };
    let entered!: () => void;
    const midSend = new Promise<void>((resolve) => (entered = resolve));
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const sink = (name: 'first' | 'second'): BrokerSink => ({
      broker: 'kafka',
      send: async (batch) => {
        calls[name] += batch.length;
        if (name === 'first' && calls.first === batch.length) {
          entered();
          await gate; // the first holder pauses with its batch still pending
        }
        return new Map(batch.map((e) => [e.id, 'delivered' as const]));
      },
    });
    const stop = new AbortController();
    const firstRun = runPublisher(t.db, t.locks, sink('first'), {
      signal: stop.signal,
      idleMs: 50,
    });
    await midSend;
    const secondRun = runPublisher(t.db, t.locks, sink('second'), {
      signal: stop.signal,
      idleMs: 50,
    });
    await judged('602');
    await new Promise((resolve) => setTimeout(resolve, 500));
    const holders = await t.sql<{ n: number }[]>`
      select count(*)::int as n from pg_locks where locktype = 'advisory' and granted and objsubid = 1
        and ((classid::bigint << 32) | objid::bigint) = hashtext('events:publish:kafka')::bigint`;
    assert.equal(holders[0]!.n, 1, 'one holder of the lock');
    assert.equal(
      calls.second,
      0,
      'the second sink is never called, pending rows or not',
    );
    release();
    await new Promise((resolve) => setTimeout(resolve, 300));
    stop.abort();
    await Promise.all([firstRun, secondRun]);
    assert.equal(calls.first, 4);
    assert.equal(calls.second, 0);
  });
});
