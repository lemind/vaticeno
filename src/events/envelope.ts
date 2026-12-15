// The event envelope: the `events` row as every broker carries it (specs/012-capacity-and-scaling/contracts/events.md).
import { z } from 'zod';

// The version writers stamp, and the versions readers read: a reader learns a new one before any writer stamps it,
// and rejects any other (contracts/events.md "Versions").
export const SCHEMA_VERSION = 1;
export const READ_VERSIONS: readonly number[] = [1];

export const EnvelopeSchema = z.object({
  id: z.uuid(),
  claimId: z.uuid(),
  seq: z.number().int().min(1),
  // Any namespace: a type a reader does not use is read and skipped, never rejected.
  type: z.string().regex(/^[a-z]+\.[a-z_]+$/),
  schemaVersion: z
    .number()
    .int()
    .refine((version) => READ_VERSIONS.includes(version)),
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
    schemaVersion: row.schemaVersion,
    origin: row.origin as Envelope['origin'],
    occurredAt: row.occurredAt?.toISOString() ?? null,
    observedAt: row.observedAt.toISOString(),
    facts: row.facts as Envelope['facts'],
  };
}
