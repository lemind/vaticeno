// The shared reader step for Node readers (spec 012 FR-1203, research R8): each event once per reader, in claim
// order. The ledger row goes in the Postgres effect's own transaction; a gap is filled from Postgres before the later
// event. Python's copy: stats/reader.py.
import { and, asc, eq, gt, lt, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Db, Tx } from '../db/client.js';
import { events, processedEvents } from '../db/schema.js';
import { log } from '../log.js';
import {
  eventAge,
  eventsRejected,
  messagesProcessed,
  timeMessage,
} from '../observability/metrics.js';
import { type Envelope, EnvelopeSchema, toEnvelope } from './envelope.js';

// What a reader does with each applied event. A Postgres change goes in the ledger row's transaction; anything else
// (a cache delete) runs after the commit, never holding the claim's lock, so it must be idempotent and safe to lose.
export type ReaderEffects = {
  inTransaction?: (tx: Tx, event: Envelope) => Promise<void>;
  afterCommit?: (event: Envelope) => Promise<void>;
};
export type ReadOutcome = 'applied' | 'duplicate' | 'rejected';

// `eventId` is the message's `event-id` header: it names the event even when the body cannot be read.
export async function readEvent(
  db: Db,
  reader: string,
  message: { eventId?: string; value: string },
  effects: ReaderEffects,
): Promise<ReadOutcome> {
  let read: Read;
  try {
    read = await timeMessage(reader, async () => {
      const done = await readOnce(db, reader, message, effects.inTransaction);
      // The gap's events too, in claim order. A failure here is logged: the ledger is committed, so a redelivery
      // would not run it again.
      if (effects.afterCommit)
        for (const event of done.applied) {
          try {
            await effects.afterCommit(event);
          } catch (error) {
            log('error', 'reader effect after commit failed', {
              event: 'events.after_commit_failed',
              reader,
              event_id: event.id,
              error: String(error),
            });
          }
        }
      return done;
    });
  } catch (error) {
    messagesProcessed.inc({ consumer: reader, outcome: 'failed' });
    throw error;
  }
  // Counted once committed: a rolled-back transaction is redelivered and would count its rejects again.
  if (read.rejects) eventsRejected.inc({ reader }, read.rejects);
  messagesProcessed.inc({ consumer: reader, outcome: read.outcome });
  // Applied only: a duplicate re-sent by a replay is old by design, not lag.
  if (read.observedAt)
    eventAge.observe(
      { consumer: reader },
      (Date.now() - new Date(read.observedAt).getTime()) / 1000,
    );
  return read.outcome;
}

// `rejects`: events this read ledgered as rejected; `observedAt`: the applied event's, for its age; `applied`: the
// events this read applied, gap included, in claim order.
type Read = {
  outcome: ReadOutcome;
  rejects: number;
  observedAt?: string;
  applied: Envelope[];
};

async function readOnce(
  db: Db,
  reader: string,
  message: { eventId?: string; value: string },
  apply: ReaderEffects['inTransaction'],
): Promise<Read> {
  const event = parseEnvelope(message.value);
  if (!event) logRejected(reader, message.eventId);
  // An unreadable body is placed by its row in Postgres; with no row it cannot be ledgered at all.
  const target = event ?? (await eventRow(db, message.eventId));
  if (!target) return { outcome: 'rejected', rejects: 1, applied: [] };
  let rejects = 0;
  const applied: Envelope[] = [];
  return db.transaction(async (tx): Promise<Read> => {
    // One claim at a time per reader, so two copies of a redelivered event cannot both pass the ledger check.
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`reader:${reader}:${target.claimId}`}))`,
    );
    if (await ledgered(tx, reader, target.id))
      return { outcome: event ? 'duplicate' : 'rejected', rejects: 0, applied };
    const [last] = await tx
      .select({ seq: sql<number>`coalesce(max(${processedEvents.seq}), 0)` })
      .from(processedEvents)
      .where(
        and(
          eq(processedEvents.reader, reader),
          eq(processedEvents.claimId, target.claimId),
        ),
      );
    // The gap below this event, even a rejected one, so a reject never carries the reader past unread events.
    const missing = await tx
      .select()
      .from(events)
      .where(
        and(
          eq(events.claimId, target.claimId),
          gt(events.seq, Number(last?.seq ?? 0)),
          lt(events.seq, target.seq),
        ),
      )
      .orderBy(asc(events.seq));
    for (const row of missing) {
      const earlier = EnvelopeSchema.safeParse(toEnvelope(row));
      if (!earlier.success) {
        logRejected(reader, row.id);
        await ledger(tx, reader, row.id, row.claimId, row.seq, 'rejected');
        rejects += 1;
        continue;
      }
      await apply?.(tx, earlier.data);
      await ledger(tx, reader, row.id, row.claimId, row.seq, 'applied');
      applied.push(earlier.data);
    }
    if (!event) {
      // Never guessed at: ledgered as rejected (so the claim's next event is not held behind it) and kept in
      // Postgres, where a fixed reader version can read it again.
      await ledger(tx, reader, target.id, target.claimId, target.seq, 'rejected');
      return { outcome: 'rejected', rejects: rejects + 1, applied };
    }
    await apply?.(tx, event);
    await ledger(tx, reader, event.id, event.claimId, event.seq, 'applied');
    applied.push(event);
    return { outcome: 'applied', rejects, observedAt: event.observedAt, applied };
  });
}

function parseEnvelope(value: string): Envelope | null {
  try {
    const result = EnvelopeSchema.safeParse(JSON.parse(value));
    return result.success ? result.data : null;
  } catch {
    return null; // not JSON: rejected by the caller with the event id from the header
  }
}

async function eventRow(db: Db, eventId: string | undefined) {
  if (!eventId || !z.uuid().safeParse(eventId).success) return null;
  const [row] = await db
    .select({ id: events.id, claimId: events.claimId, seq: events.seq })
    .from(events)
    .where(eq(events.id, eventId));
  return row ?? null;
}

function logRejected(reader: string, eventId: string | undefined) {
  log('error', 'event envelope rejected', {
    event: 'events.envelope_rejected',
    reader,
    event_id: eventId ?? null,
  });
}

async function ledgered(tx: Tx, reader: string, eventId: string) {
  const [row] = await tx
    .select({ id: processedEvents.eventId })
    .from(processedEvents)
    .where(
      and(eq(processedEvents.reader, reader), eq(processedEvents.eventId, eventId)),
    );
  return !!row;
}

async function ledger(
  db: Tx,
  reader: string,
  eventId: string,
  claimId: string,
  seq: number,
  outcome: 'applied' | 'rejected',
) {
  await db
    .insert(processedEvents)
    .values({ reader, eventId, claimId, seq, outcome })
    .onConflictDoNothing();
}
