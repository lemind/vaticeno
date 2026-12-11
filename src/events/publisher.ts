// The publisher (spec 012 FR-1202, research R2): each broker's pending events, oldest `pos` first, sent and then
// marked in one transaction. One loop per broker, each under its own session advisory lock, each with its own backoff.
import { setTimeout as sleep } from 'node:timers/promises';
import { and, asc, eq, inArray } from 'drizzle-orm';
import type { Sql } from 'postgres';
import type { Db } from '../db/client.js';
import {
  type BROKERS,
  eventDeliveries,
  eventPending,
  events,
} from '../db/schema.js';
import { assertSessionPooler } from '../jobs/lock.js';
import { log } from '../log.js';
import { captureError } from '../observe.js';
import { type Envelope, toEnvelope } from './envelope.js';

export type Broker = (typeof BROKERS)[number];
export type Delivery = 'delivered' | 'not_applicable';

// A broker's sender. The map says what became of each event; one missing from it stays pending and is sent again.
export type BrokerSink = {
  broker: Broker;
  send(batch: Envelope[]): Promise<Map<string, Delivery>>;
};

export const BATCH_SIZE = 500;

// One pass: up to `limit` pending events of this broker. Returns how many left the pending list.
export async function publishBatch(
  db: Db,
  sink: BrokerSink,
  limit = BATCH_SIZE,
): Promise<number> {
  const rows = await db
    .select({
      id: events.id,
      claimId: events.claimId,
      seq: events.seq,
      type: events.type,
      schemaVersion: events.schemaVersion,
      origin: events.origin,
      occurredAt: events.occurredAt,
      observedAt: events.observedAt,
      facts: events.facts,
    })
    .from(eventPending)
    .innerJoin(events, eq(events.id, eventPending.eventId))
    .where(eq(eventPending.broker, sink.broker))
    .orderBy(asc(eventPending.pos))
    .limit(limit);
  if (rows.length === 0) return 0;
  const done = await sink.send(rows.map(toEnvelope));
  const ids = [...done.keys()];
  if (ids.length > 0) await markSent(db, sink.broker, done, ids);
  // Something the broker would not take (a returned task): an error, so the loop backs off rather than spins.
  if (ids.length < rows.length)
    throw new Error(`${rows.length - ids.length} events refused by ${sink.broker}`);
  return ids.length;
}

async function markSent(
  db: Db,
  broker: Broker,
  done: Map<string, Delivery>,
  ids: string[],
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx
      .delete(eventPending)
      .where(
        and(eq(eventPending.broker, broker), inArray(eventPending.eventId, ids)),
      );
    await tx
      .insert(eventDeliveries)
      .values(
        ids.map((eventId) => ({
          eventId,
          broker,
          status: done.get(eventId)!,
        })),
      )
      .onConflictDoNothing();
  });
}

export type PublisherOptions = {
  signal?: AbortSignal;
  idleMs?: number; // pause when nothing is pending
  maxBackoffMs?: number; // a failing broker waits up to this long between passes
};

// Runs until `signal` aborts. Publishes nothing without the broker's lock; a second publisher waits for it. The
// lock lives on one reserved connection: if that connection fails, the loop throws rather than run unlocked.
export async function runPublisher(
  db: Db,
  lockSql: Sql,
  sink: BrokerSink,
  { signal, idleMs = 1000, maxBackoffMs = 60_000 }: PublisherOptions = {},
): Promise<void> {
  assertSessionPooler();
  const lock = `events:publish:${sink.broker}`;
  const conn = await lockSql.reserve();
  let held = false;
  try {
    while (!signal?.aborted) {
      const [row] = await conn<
        { locked: boolean }[]
      >`select pg_try_advisory_lock(hashtext(${lock})) as locked`;
      if (row?.locked) {
        held = true;
        break;
      }
      log('info', 'another publisher holds the lock; waiting', {
        event: 'events.publisher_waiting',
        broker: sink.broker,
      });
      await pause(idleMs * 5, signal);
    }
    let backoff = 0;
    while (held && !signal?.aborted) {
      await conn`select 1`; // the lock's connection is alive, so the lock is still ours
      try {
        const sent = await publishBatch(db, sink);
        backoff = 0;
        if (sent < BATCH_SIZE) await pause(idleMs, signal);
      } catch (error) {
        backoff = Math.min(maxBackoffMs, backoff ? backoff * 2 : 1000);
        captureError(error, {
          event: 'events.publish_failed',
          broker: sink.broker,
          retry_ms: backoff,
        });
        await pause(backoff, signal);
      }
    }
  } finally {
    // A dead connection has dropped the lock already; the unlock only matters on a clean stop.
    if (held)
      await conn`select pg_advisory_unlock(hashtext(${lock}))`.catch((error) =>
        log('warn', 'publisher lock not released', {
          event: 'events.unlock_failed',
          broker: sink.broker,
          error: String(error),
        }),
      );
    conn.release();
  }
}

// A wait that ends early on abort. timers/promises drops its abort listener when the timer fires.
async function pause(ms: number, signal?: AbortSignal): Promise<void> {
  await sleep(ms, undefined, { signal }).catch((error: unknown) => {
    if (!signal?.aborted) throw error;
  });
}
