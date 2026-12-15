import { and, asc, eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { claims, corrections, resolutions } from '../db/schema.js';
import { recordEvent } from './record.js';

// Claims older than the log have no events (spec 012 FR-1207, data-model "History older than the log"): each gets
// the events its rows already show, in order, at their original times, marked `backfilled`. A claim with any event
// is skipped, so a rerun writes nothing.
export async function backfillEvents(
  db: Db,
): Promise<{ claims: number; events: number }> {
  const pending = await db
    .select({ id: claims.id })
    .from(claims)
    .where(eq(claims.eventSeq, 0))
    .orderBy(asc(claims.createdAt));
  let done = 0;
  let written = 0;
  for (const { id } of pending) {
    const count = await db.transaction(async (tx) => {
      const [claim] = await tx
        .select()
        .from(claims)
        .where(and(eq(claims.id, id), eq(claims.eventSeq, 0)))
        .for('update');
      if (!claim) return 0; // written meanwhile by the live code
      const [verdict] = await tx
        .select()
        .from(resolutions)
        .where(
          and(eq(resolutions.claimId, id), eq(resolutions.reviewStatus, 'final')),
        );
      const [correction] = await tx
        .select()
        .from(corrections)
        .where(eq(corrections.claimId, id));
      const common = { slug: claim.slug, backfilled: true as const };
      await recordEvent(
        tx,
        id,
        'claim.recorded',
        {
          ...common,
          authorXUserId: claim.authorXUserId,
          deadlineAt: claim.deadlineAt?.toISOString() ?? null,
          sourceKind: claim.resolutionMethod ?? null,
        },
        claim.createdAt,
      );
      let n = 1;
      if (claim.lockedSourceVersion) {
        const lockedAt = claim.lockAt ?? claim.createdAt;
        await recordEvent(
          tx,
          id,
          'claim.locked',
          { ...common, lockedAt: lockedAt.toISOString() },
          lockedAt,
        );
        n++;
      }
      if (verdict?.outcome && verdict.decidedBy) {
        await recordEvent(
          tx,
          id,
          'claim.judged',
          {
            ...common,
            authorXUserId: claim.authorXUserId,
            outcome: verdict.outcome,
            decidedBy: verdict.decidedBy,
            ...(verdict.voidReason ? { voidReason: verdict.voidReason } : {}),
          },
          verdict.decidedAt ?? verdict.createdAt,
        );
        n++;
      }
      if (correction) {
        await recordEvent(
          tx,
          id,
          'claim.corrected',
          {
            ...common,
            authorXUserId: claim.authorXUserId,
            from: correction.fromOutcome,
            to: correction.toOutcome,
            decidedBy: correction.decidedBy,
            reasonCode: (correction.chainReason as 1 | 2 | 3 | null) ?? null,
          },
          correction.createdAt,
        );
        n++;
      }
      return n;
    });
    if (count > 0) done++;
    written += count;
  }
  return { claims: done, events: written };
}
