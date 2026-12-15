import { eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Tx } from '../db/client.js';
import {
  BROKERS,
  claims,
  DECIDED_BY,
  eventPending,
  events,
  OUTCOMES,
  RESOLUTION_METHODS,
  VOID_REASONS,
} from '../db/schema.js';
import { eventBrokers } from '../config.js';
import { SCHEMA_VERSION } from './envelope.js';

// Facts per type (specs/012-capacity-and-scaling/contracts/events.md, schema version 1): ids and enums only, never
// post text. Strict, so a field nobody declared cannot slip in.
const slug = z.string().min(1);
// X user ids are numeric; seeds and fixtures use their own markers, so only the shape of an id is checked.
const xUserId = z.string().regex(/^[\w-]{1,64}$/);
const backfilled = z.literal(true).optional();
const iso = z.iso.datetime({ offset: true });

export const DB_EVENT_FACTS = {
  'claim.recorded': z.strictObject({
    slug,
    authorXUserId: xUserId,
    deadlineAt: iso.nullable(),
    // The claim's resolution method; null while the claim has none (needs info, rejected).
    sourceKind: z.enum(RESOLUTION_METHODS).nullable(),
    backfilled,
  }),
  'claim.locked': z.strictObject({ slug, lockedAt: iso, backfilled }),
  'claim.judged': z.strictObject({
    slug,
    authorXUserId: xUserId,
    outcome: z.enum(OUTCOMES),
    decidedBy: z.enum(DECIDED_BY),
    voidReason: z.enum(VOID_REASONS).optional(),
    backfilled,
  }),
  'claim.corrected': z.strictObject({
    slug,
    authorXUserId: xUserId,
    from: z.enum(OUTCOMES),
    to: z.enum(OUTCOMES),
    decidedBy: z.enum(DECIDED_BY),
    // Null only for a backfilled correction written before 0032 gave every correction its code.
    reasonCode: z.union([z.literal(1), z.literal(2), z.literal(3)]).nullable(),
    backfilled,
  }),
} as const;

export type DbEventType = keyof typeof DB_EVENT_FACTS;
export type DbEventFacts<T extends DbEventType> = z.input<
  (typeof DB_EVENT_FACTS)[T]
>;

// The brokers this deployment runs (EVENT_BROKERS, read as config.ts reads it). Unset on the droplet, which runs no
// publisher: its events are kept, with no pending rows left to pile up (spec 012, owner 2026-12-14).
export function deliveringBrokers(env: NodeJS.ProcessEnv = process.env) {
  const named = eventBrokers(env);
  return BROKERS.filter((broker) => named.includes(broker)); // in BROKERS' order, as the publisher reads them
}

// One fact about a claim, in the transaction that made the change (spec 012 FR-1201). Raising `event_seq` takes the
// claim's row lock, so two writers on one claim get consecutive numbers in commit order; each running broker's
// pending row goes in with it, and a rollback leaves nothing behind. `brokers`: this process's, unless a test names them.
export async function recordEvent<T extends DbEventType>(
  tx: Tx,
  claimId: string,
  type: T,
  facts: DbEventFacts<T>,
  occurredAt: Date,
  brokers: readonly (typeof BROKERS)[number][] = deliveringBrokers(),
): Promise<{ id: string; seq: number; pos: number }> {
  const parsed = DB_EVENT_FACTS[type].parse(facts);
  const [claim] = await tx
    .update(claims)
    .set({ eventSeq: sql`${claims.eventSeq} + 1` })
    .where(eq(claims.id, claimId))
    .returning({ seq: claims.eventSeq });
  if (!claim) throw new Error(`recordEvent: no claim ${claimId}`);
  const [event] = await tx
    .insert(events)
    .values({
      claimId,
      seq: claim.seq,
      type,
      origin: 'db',
      schemaVersion: SCHEMA_VERSION,
      facts: parsed,
      occurredAt,
    })
    .returning({ id: events.id, pos: events.pos });
  if (brokers.length > 0)
    await tx
      .insert(eventPending)
      .values(
        brokers.map((broker) => ({ eventId: event!.id, broker, pos: event!.pos })),
      );
  return { id: event!.id, seq: claim.seq, pos: event!.pos };
}
