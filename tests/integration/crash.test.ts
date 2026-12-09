// Spec 012 SC-1201 (T1218, Node half): 1,000 changes, the publisher crashing at random points (before a send, after
// a send but before its mark) and the log failing for stretches; a reader that reads redelivered copies. Every event
// reaches the reader once, in claim order.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import type { KafkaJS } from '@confluentinc/kafka-javascript';
import { consumeLog, createKafka, kafkaSink } from '../../src/events/kafka.js';
import { type BrokerSink, publishBatch } from '../../src/events/publisher.js';
import { readEvent } from '../../src/events/reader.js';
import { recordEvent } from '../../src/events/record.js';
import { insertClaim, setupTestDb, type TestDb } from './helpers.js';

const KAFKA = (process.env.KAFKA_BROKERS ?? 'localhost:9092').split(',');
const CLAIMS = 200;
const EVENTS_PER_CLAIM = 5; // recorded, locked, judged, two corrections: 1,000 events
const READER = 'crash:v1';

let t: TestDb;
let kafka: KafkaJS.Kafka;
let topic: string;
before(async () => {
  t = await setupTestDb();
  kafka = createKafka(KAFKA, 'vaticeno-crash-test');
  topic = `claim-events-crash-${randomUUID().slice(0, 8)}`;
  const admin = kafka.admin();
  await admin.connect();
  await admin.createTopics({ topics: [{ topic, numPartitions: 6 }] });
  await admin.disconnect();
});
after(async () => {
  const admin = kafka.admin();
  await admin.connect();
  await admin.deleteTopics({ topics: [topic] });
  await admin.disconnect();
  await t.close();
});

// A seeded random, so a failing run can be repeated.
function random(seed: number) {
  let state = seed;
  return () => {
    state = (state * 1103515245 + 12345) % 2 ** 31;
    return state / 2 ** 31;
  };
}

async function recordChanges() {
  for (let i = 0; i < CLAIMS; i++) {
    const claim = await insertClaim(t.sql, 'resolved', { author_x_user_id: '200' });
    await t.db.transaction(async (tx) => {
      const base = { slug: claim.slug, authorXUserId: '200' };
      await recordEvent(
        tx,
        claim.id,
        'claim.recorded',
        { ...base, deadlineAt: null, sourceKind: null },
        new Date(),
      );
      await recordEvent(
        tx,
        claim.id,
        'claim.locked',
        { slug: claim.slug, lockedAt: new Date().toISOString() },
        new Date(),
      );
      await recordEvent(
        tx,
        claim.id,
        'claim.judged',
        { ...base, outcome: 'hit', decidedBy: 'evidence' },
        new Date(),
      );
      for (const [from, to] of [
        ['hit', 'miss'],
        ['miss', 'hit'],
      ] as const)
        await recordEvent(
          tx,
          claim.id,
          'claim.corrected',
          { ...base, from, to, decidedBy: 'human', reasonCode: 1 },
          new Date(),
        );
    });
  }
}

test(
  'every event reaches the reader once, in claim order, whatever crashes',
  { timeout: 300_000 },
  async () => {
    await recordChanges();
    const total = CLAIMS * EVENTS_PER_CLAIM;
    const roll = random(1201);
    const real = await kafkaSink(kafka, topic);
    let crashes = 0;
    // The publisher process dies at random points; the broker refuses for a while now and then.
    const crashing: BrokerSink = {
      broker: 'kafka',
      async send(batch) {
        const dice = roll();
        if (dice < 0.15) throw new Error('broker down');
        if (dice < 0.3) throw new Error('publisher killed before the send');
        const done = await real.send(batch);
        if (dice < 0.5)
          throw new Error('publisher killed after the send, before the mark');
        return done;
      },
    };
    try {
      for (let pass = 0; pass < 500; pass++) {
        const left = (
          await t.sql`select count(*)::int as n from event_pending where broker = 'kafka'`
        )[0]!.n;
        if (left === 0) break;
        try {
          await publishBatch(t.db, crashing, 1 + Math.floor(roll() * 120));
        } catch {
          crashes++; // the restarted publisher reads the pending rows again
        }
      }
    } finally {
      await real.close();
    }
    assert.ok(crashes > 10, 'crashes happened');
    assert.equal(
      (
        await t.sql`select count(*)::int as n from event_pending where broker = 'kafka'`
      )[0]!.n,
      0,
    );

    // The reader, killed and restarted: each run reads every message on the topic, copies included, again.
    const admin = kafka.admin();
    await admin.connect();
    const offsets = await admin.fetchTopicOffsets(topic);
    await admin.disconnect();
    const messages = offsets.reduce(
      (sum, p) => sum + Number(p.high) - Number(p.low),
      0,
    );
    assert.ok(messages > total, 'the crashes left copies on the topic');
    const applied = new Map<string, number[]>();
    for (let run = 0; run < 2; run++) {
      let done!: () => void;
      const caughtUp = new Promise<void>((resolve) => (done = resolve));
      let read = 0;
      const consumer = await consumeLog(
        kafka,
        { groupId: `crash-${run}-${randomUUID()}`, topic },
        async (message) => {
          await readEvent(t.db, READER, message, async (_tx, event) => {
            applied.set(event.claimId, [
              ...(applied.get(event.claimId) ?? []),
              event.seq,
            ]);
          });
          if (++read >= messages) done();
        },
      );
      await Promise.race([
        caughtUp,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error('reader timed out')), 120_000),
        ),
      ]);
      await consumer.disconnect();
    }

    assert.equal(applied.size, CLAIMS);
    for (const seqs of applied.values())
      assert.deepEqual(seqs, [1, 2, 3, 4, 5], 'once each, in order');
    const ledger =
      await t.sql`select count(*)::int as n from processed_events where reader = ${READER}`;
    assert.equal(ledger[0]!.n, total);
  },
);
