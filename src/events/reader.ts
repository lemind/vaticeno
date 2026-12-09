// The shared reader step for Node readers (spec 012 FR-1203, research R8): each event once per reader, in claim
// order. The ledger row goes in the effect's own transaction; a gap is filled from Postgres before the later event.
import { and, asc, eq, gt, lt, sql } from 'drizzle-orm';
import type { Db, Tx } from '../db/client.js';
import { events, processedEvents } from '../db/schema.js';
import { log } from '../log.js';
import { type Envelope, EnvelopeSchema, toEnvelope } from './envelope.js';

export type ReaderEffect = (tx: Tx, event: Envelope) => Promise<void>;
export type ReadOutcome = 'applied' | 'duplicate' | 'rejected';

// Counted for the reader's `events_rejected_total` metric (T1237).
export const readerCounts = { rejected: 0 };

// `eventId` is the message's `event-id` header: it names the event even when the body cannot be read.
export async function readEvent(
  db: Db,
  reader: string,
  message: { eventId?: string; value: string },
  apply: ReaderEffect,
): Promise<ReadOutcome> {
  const parsed = parseEnvelope(message.value);
  if (!parsed) return rejectUnreadable(db, reader, message.eventId);
  const event = parsed;
  return db.transaction(async (tx) => {
    // One claim at a time per reader, so two copies of a redelivered event cannot both pass the ledger check.
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtext(${`reader:${reader}:${event.claimId}`}))`,
    );
    if (await ledgered(tx, reader, event.id)) return 'duplicate';
    const [last] = await tx
      .select({ seq: sql<number>`coalesce(max(${processedEvents.seq}), 0)` })
      .from(processedEvents)
      .where(
        and(
          eq(processedEvents.reader, reader),
          eq(processedEvents.claimId, event.claimId),
        ),
      );
    const missing = await tx
      .select()
      .from(events)
      .where(
        and(
          eq(events.claimId, event.claimId),
          gt(events.seq, Number(last?.seq ?? 0)),
          lt(events.seq, event.seq),
        ),
      )
      .orderBy(asc(events.seq));
    for (const row of missing) {
      const earlier = EnvelopeSchema.safeParse(toEnvelope(row));
      if (!earlier.success) {
        rejected(reader, row.id);
        await ledger(tx, reader, row.id, row.claimId, row.seq, 'rejected');
        continue;
      }
      await apply(tx, earlier.data);
      await ledger(tx, reader, row.id, row.claimId, row.seq, 'applied');
    }
    await apply(tx, event);
    await ledger(tx, reader, event.id, event.claimId, event.seq, 'applied');
    return 'applied';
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

// Never guessed at: the event is ledgered as rejected (so the claim's next event is not held behind a gap) and
// stays in Postgres, where a fixed reader version can read it again.
async function rejectUnreadable(
  db: Db,
  reader: string,
  eventId: string | undefined,
): Promise<ReadOutcome> {
  rejected(reader, eventId);
  if (!eventId || !/^[0-9a-f-]{36}$/i.test(eventId)) return 'rejected';
  const [row] = await db
    .select({ claimId: events.claimId, seq: events.seq })
    .from(events)
    .where(eq(events.id, eventId));
  if (row) await ledger(db, reader, eventId, row.claimId, row.seq, 'rejected');
  return 'rejected';
}

function rejected(reader: string, eventId: string | undefined) {
  readerCounts.rejected++;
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
  db: Db | Tx,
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
