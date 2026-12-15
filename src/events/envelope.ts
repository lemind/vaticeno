// The event envelope: the `events` row as every broker carries it (specs/012-capacity-and-scaling/contracts/events.md).
import { z } from 'zod';

// The only version a reader understands; a newer one is rejected, never read by these rules (contracts/events.md).
export const SCHEMA_VERSION = 1;

export const EnvelopeSchema = z.object({
  id: z.uuid(),
  claimId: z.uuid(),
  seq: z.number().int().min(1),
  type: z.string().regex(/^(claim|stake)\.[a-z]+$/),
  schemaVersion: z.literal(SCHEMA_VERSION),
  origin: z.enum(['db', 'chain']),
  occurredAt: z.iso.datetime({ offset: true }).nullable(),
  observedAt: z.iso.datetime({ offset: true }),
  facts: z.record(z.string(), z.unknown()),
});

export type Envelope = z.infer<typeof EnvelopeSchema>;

// What the publisher and the gap filler read from `events`.
export type EventRow = {
  id: string;
  claimId: string;
  seq: number;
  type: string;
  schemaVersion: number;
  origin: string;
  occurredAt: Date | null;
  observedAt: Date;
  facts: unknown;
};

export function toEnvelope(row: EventRow): Envelope {
  return {
    id: row.id,
    claimId: row.claimId,
    seq: row.seq,
    type: row.type,
    schemaVersion: row.schemaVersion as Envelope['schemaVersion'], // checked by EnvelopeSchema where it is read
    origin: row.origin as Envelope['origin'],
    occurredAt: row.occurredAt?.toISOString() ?? null,
    observedAt: row.observedAt.toISOString(),
    facts: row.facts as Envelope['facts'],
  };
}
