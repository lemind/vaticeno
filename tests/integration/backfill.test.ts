// Spec 012 T1211a: claims older than the log get the events their rows already show, once.
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { backfillEvents } from '../../src/events/backfill.js';
import { recordEvent } from '../../src/events/record.js';
import { insertClaim, insertEvidence, setupTestDb, type TestDb } from './helpers.js';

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

// A claim as the code before 0033 left it: recorded, locked, judged MISS, corrected to HIT; no events.
async function oldClaim() {
  const claim = await insertClaim(t.sql, 'resolved', {
    author_x_user_id: '777',
    locked_source_version: 'v1',
    created_at: '2026-10-01T10:00:00Z',
  });
  const evidence = await insertEvidence(t.sql, claim.id, { says: 'miss' });
  await t.sql`insert into resolutions (claim_id, outcome, decided_by, review_status, decided_at, deciding_evidence_id)
    values (${claim.id}, 'miss', 'evidence', 'final', '2027-01-01T02:00:00Z', ${evidence.id})`;
  await t.sql`insert into corrections (claim_id, from_outcome, to_outcome, reason, decided_by, chain_reason, created_at)
    values (${claim.id}, 'miss', 'hit', 'the source was revised', 'human', 1, '2027-01-02T00:00:00Z')`;
  return claim;
}

test('a judged, then corrected claim gets four backfilled events; author counts from them match its published verdict', async () => {
  const claim = await oldClaim();
  assert.deepEqual(await backfillEvents(t.db), { claims: 1, events: 4 });

  const rows = await t.sql<
    {
      seq: number;
      type: string;
      facts: Record<string, unknown>;
      occurred_at: Date;
    }[]
  >`select seq, type, facts, occurred_at from events where claim_id = ${claim.id} order by seq`;
  assert.deepEqual(
    rows.map((r) => [r.seq, r.type, r.facts.backfilled]),
    [
      [1, 'claim.recorded', true],
      [2, 'claim.locked', true],
      [3, 'claim.judged', true],
      [4, 'claim.corrected', true],
    ],
  );
  assert.equal(
    new Date(rows[0]!.occurred_at).toISOString(),
    '2026-10-01T10:00:00.000Z',
  );
  assert.equal(
    new Date(rows[2]!.occurred_at).toISOString(),
    '2027-01-01T02:00:00.000Z',
  );

  // What the statistics reader does with them: a verdict adds one count, a correction moves it.
  const counts: Record<string, number> = { hit: 0, miss: 0, void: 0 };
  for (const { type, facts } of rows) {
    if (type === 'claim.judged') counts[facts.outcome as string]!++;
    if (type === 'claim.corrected') {
      counts[facts.from as string]!--;
      counts[facts.to as string]!++;
    }
  }
  const [published] = await t.sql<{ outcome: string }[]>`
    select outcome from published_verdicts where claim_id = ${claim.id}`;
  assert.deepEqual(counts, { hit: 0, miss: 0, void: 0, [published!.outcome]: 1 });
  assert.equal(published!.outcome, 'hit');
});

test('a rerun writes nothing, and a claim the live code already wrote for is skipped', async () => {
  await oldClaim();
  const live = await insertClaim(t.sql, 'draft');
  await t.db.transaction((tx) =>
    recordEvent(
      tx,
      live.id,
      'claim.locked',
      { slug: live.slug, lockedAt: new Date().toISOString() },
      new Date(),
    ),
  );
  assert.deepEqual(await backfillEvents(t.db), { claims: 1, events: 4 });
  assert.deepEqual(await backfillEvents(t.db), { claims: 0, events: 0 });
  const [row] = await t.sql<{ n: number }[]>`
    select count(*)::int as n from events where claim_id = ${live.id}`;
  assert.equal(row!.n, 1);
});
