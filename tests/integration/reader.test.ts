// Spec 012 US1 (T1216, T1217): a reader acts on each event once, in claim order, filling a gap from Postgres; a
// malformed envelope is ledgered as rejected and never holds up the claim. And a replay makes events pending again.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { toEnvelope } from '../../src/events/envelope.js';
import { readEvent, type ReaderEffects } from '../../src/events/reader.js';
import { recordEvent } from '../../src/events/record.js';
import { queueNeverSent, replayDeliveries } from '../../src/events/replay.js';
import { events } from '../../src/db/schema.js';
import { insertClaim, setupTestDb, type TestDb } from './helpers.js';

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

const READER = 'test:v1';

// Three events of one claim, as the log would carry them.
async function threeEvents() {
  const claim = await insertClaim(t.sql, 'resolved');
  await t.db.transaction(async (tx) => {
    await recordEvent(
      tx,
      claim.id,
      'claim.recorded',
      { slug: claim.slug, authorXUserId: '200', deadlineAt: null, sourceKind: null },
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
      {
        slug: claim.slug,
        authorXUserId: '200',
        outcome: 'miss',
        decidedBy: 'evidence',
      },
      new Date(),
    );
  });
  const rows = await t.db.select().from(events).orderBy(events.seq);
  return rows.map((row) => ({
    eventId: row.id,
    value: JSON.stringify(toEnvelope(row)),
  }));
}

function recorder() {
  const applied: number[] = [];
  const apply: ReaderEffects = {
    inTransaction: async (_tx, event) => {
      applied.push(event.seq);
    },
  };
  return { applied, apply };
}

describe('a reader', () => {
  test('acts on a duplicate once', async () => {
    const [first] = await threeEvents();
    const { applied, apply } = recorder();
    assert.equal(await readEvent(t.db, READER, first!, apply), 'applied');
    assert.equal(await readEvent(t.db, READER, first!, apply), 'duplicate');
    assert.deepEqual(applied, [1]);
  });

  test('fills a gap from Postgres before the later event', async () => {
    const [, , third] = await threeEvents();
    const { applied, apply } = recorder();
    assert.equal(await readEvent(t.db, READER, third!, apply), 'applied');
    assert.deepEqual(applied, [1, 2, 3]);
    const ledger =
      await t.sql`select seq from processed_events where reader = ${READER} order by seq`;
    assert.deepEqual(
      ledger.map((r) => r.seq),
      [1, 2, 3],
    );
  });

  test('an outside effect runs after the commit, the gap included, once, and its failure fails nothing', async () => {
    const [, , third] = await threeEvents();
    const seen: { seq: number; ledgered: number }[] = [];
    const effects: ReaderEffects = {
      afterCommit: async (event) => {
        const [row] =
          await t.sql`select count(*)::int as n from processed_events where reader = ${READER}`;
        seen.push({ seq: event.seq, ledgered: row!.n });
        if (event.seq === 2) throw new Error('cache down');
      },
    };
    assert.equal(await readEvent(t.db, READER, third!, effects), 'applied');
    assert.equal(await readEvent(t.db, READER, third!, effects), 'duplicate');
    assert.deepEqual(seen, [
      { seq: 1, ledgered: 3 },
      { seq: 2, ledgered: 3 },
      { seq: 3, ledgered: 3 },
    ]);
  });

  test('a newer schema version is ledgered as rejected, never read by these rules', async () => {
    const [first] = await threeEvents();
    const { applied, apply } = recorder();
    const newer = { ...JSON.parse(first!.value), schemaVersion: 2 };
    assert.equal(
      await readEvent(
        t.db,
        READER,
        { ...first!, value: JSON.stringify(newer) },
        apply,
      ),
      'rejected',
    );
    assert.deepEqual(applied, []);
    const [row] =
      await t.sql`select outcome from processed_events where reader = ${READER}`;
    assert.equal(row!.outcome, 'rejected');
  });

  test('a malformed envelope is ledgered as rejected and does not hold up the next event', async () => {
    const [first, second] = await threeEvents();
    const { applied, apply } = recorder();
    await readEvent(t.db, READER, first!, apply);
    assert.equal(
      await readEvent(
        t.db,
        READER,
        { eventId: second!.eventId, value: '{"not":"an envelope"' },
        apply,
      ),
      'rejected',
    );
    const [rejected] = await t.sql`
      select outcome from processed_events where reader = ${READER} and event_id = ${second!.eventId}`;
    assert.equal(rejected!.outcome, 'rejected');
    const third = (await threeEventsOf(first!.eventId))[2]!;
    assert.equal(await readEvent(t.db, READER, third, apply), 'applied');
    assert.deepEqual(
      applied,
      [1, 3],
      'the rejected event is not guessed at, and 3 is not held back',
    );
  });

  test('an unreadable event first read fills the gap below it before it is ledgered as rejected', async () => {
    const [, second, third] = await threeEvents();
    const { applied, apply } = recorder();
    assert.equal(
      await readEvent(
        t.db,
        READER,
        { eventId: second!.eventId, value: 'not json' },
        apply,
      ),
      'rejected',
    );
    assert.equal(await readEvent(t.db, READER, third!, apply), 'applied');
    assert.deepEqual(applied, [1, 3], 'event 1 is never skipped');
  });
});

// The same claim's events, read back from Postgres.
async function threeEventsOf(eventId: string) {
  const [row] = await t.sql`select claim_id from events where id = ${eventId}`;
  const rows = await t.db.select().from(events).orderBy(events.seq);
  return rows
    .filter((r) => r.claimId === row!.claim_id)
    .map((r) => ({ eventId: r.id, value: JSON.stringify(toEnvelope(r)) }));
}

describe('a replay', () => {
  test('makes delivered events pending again, a chain event with no occurred_at included', async () => {
    const claim = await insertClaim(t.sql, 'locked');
    await t.sql`update claims set event_seq = 1 where id = ${claim.id}`;
    const [chain] = await t.sql<{ id: string; pos: string }[]>`
      insert into events (claim_id, seq, type, origin, facts, occurred_at, network, contract, stake_id,
        observed_block_number, observed_block_hash)
      values (${claim.id}, 1, 'stake.expired', 'chain', ${JSON.stringify({ derived: true })}::jsonb, null, 'base-sepolia',
        '0xabc', 7, 100, '0xhash')
      returning id, pos`;
    await t.sql`insert into event_deliveries (event_id, broker, status) values
      (${chain!.id}, 'kafka', 'delivered'), (${chain!.id}, 'rabbitmq', 'not_applicable')`;
    assert.equal(await replayDeliveries(t.db, 'kafka'), 1);
    const [pending] =
      await t.sql`select broker, pos from event_pending where event_id = ${chain!.id}`;
    assert.equal(pending!.broker, 'kafka');
    assert.equal(String(pending!.pos), String(chain!.pos));
    assert.equal(
      await replayDeliveries(t.db, 'rabbitmq'),
      0,
      'not_applicable rows stay',
    );
    const left =
      await t.sql`select broker from event_deliveries where event_id = ${chain!.id}`;
    assert.deepEqual(
      left.map((r) => r.broker),
      ['rabbitmq'],
    );
  });

  test('queues, once, the events a broker never had: a database that ran with none', async () => {
    const [first] = await threeEvents();
    await t.sql`delete from event_pending`; // the droplet names no broker
    await t.sql`insert into event_deliveries (event_id, broker, status)
      values (${first!.eventId}, 'kafka', 'delivered')`;
    assert.equal(
      await queueNeverSent(t.db, 'kafka'),
      2,
      'the delivered one is not sent again',
    );
    assert.equal(await queueNeverSent(t.db, 'kafka'), 0, 'already queued');
  });

  test('only the deliveries inside the window', async () => {
    const [first] = await threeEvents();
    await t.sql`delete from event_pending`; // as if the publisher had sent everything
    await t.sql`insert into event_deliveries (event_id, broker, status, delivered_at)
      values (${first!.eventId}, 'kafka', 'delivered', '2026-01-01T00:00:00Z')`;
    assert.equal(
      await replayDeliveries(t.db, 'kafka', {
        from: new Date('2026-02-01T00:00:00Z'),
      }),
      0,
    );
    assert.equal(
      await replayDeliveries(t.db, 'kafka', {
        from: new Date('2025-12-01T00:00:00Z'),
        to: new Date('2026-02-01T00:00:00Z'),
      }),
      1,
    );
  });
});
