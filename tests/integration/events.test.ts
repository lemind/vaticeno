// Spec 012 US1 (T1208): every change to a claim is one event, in the change's own transaction, numbered per claim.
import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import type { Proposal } from '../../src/contract/proposal.js';
import type { Coinbase } from '../../src/feeds/coinbase.js';
import { recordEvent } from '../../src/events/record.js';
import { type ClaimDeps, submitClaim } from '../../src/lifecycle/claims.js';
import { lockDueDrafts } from '../../src/lifecycle/lock.js';
import { createMemorySourceReader } from '../../src/lifecycle/source-reader.js';
import type { LlmClient } from '../../src/llm/client.js';
import { decideByHuman } from '../../src/resolve/manual.js';
import { correctByHand } from '../../src/resolve/recheck.js';
import {
  asPost,
  insertClaim,
  insertEvidence,
  setupTestDb,
  type TestDb,
  VALID_CONTRACT,
} from './helpers.js';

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

const T0 = new Date('2026-09-30T12:00:00Z');
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);
const POST = '5001';
const TEXT = 'BTC closes above 150k by end of 2026';

function deps(): ClaimDeps {
  const llm = {
    mode: 'replay',
    generateJson: async () => ({
      data: {
        is_prediction: true,
        x_rules_ok: true,
        unclear: [],
        unclear_explanation: '',
        examples: [],
        self_confidence: 0.8,
        contract: VALID_CONTRACT as Proposal['contract'],
      } satisfies Proposal,
      costs: [],
    }),
  } as unknown as LlmClient;
  return {
    db: t.db,
    llm,
    coinbase: { productStatus: async () => 'online' } as unknown as Coinbase,
    normalizerModel: 'm',
    answerModel: 'm',
  };
}

const eventsOf = (claimId: string) =>
  t.sql<
    {
      seq: number;
      type: string;
      origin: string;
      facts: Record<string, unknown>;
      pos: string;
    }[]
  >`
    select seq, type, origin, facts, pos from events where claim_id = ${claimId} order by seq`;

test('recorded, locked, judged and corrected: four events, seq 1–4, the contract facts, two pending rows each', async () => {
  const d = deps();
  const { slug } = await submitClaim(d, {
    post: asPost(TEXT),
    authorId: '200',
    sourceTweetId: POST,
    summonTweetId: 's',
    sourceVersion: 'v1',
    now: T0,
  });
  const reader = createMemorySourceReader({
    [POST]: { versionId: 'v1', text: TEXT },
  });
  await lockDueDrafts({ ...d, reader }, at(15));
  const [claim] = await t.sql<{ id: string; status: string }[]>`
    select id, status from claims where slug = ${slug!}`;
  assert.equal(claim!.status, 'locked');

  // The resolver left it for a person (its own test covers how); a person judges, later corrects.
  await t.sql`update claims set status = 'resolving' where id = ${claim!.id}`;
  await t.sql`insert into resolutions (claim_id, review_status) values (${claim!.id}, 'needs_human')`;
  const missing = await insertEvidence(t.sql, claim!.id, { says: 'miss' });
  const shown = await insertEvidence(t.sql, claim!.id, { says: 'hit' });
  await decideByHuman(t.db, {
    slug: slug!,
    outcome: 'miss',
    decidingEvidenceId: missing.id,
    note: 'checked',
    now: at(60),
  });
  assert.equal(
    await correctByHand(t.db, slug!, 'hit', shown.id, 'the close was above', 2),
    true,
  );

  const rows = await eventsOf(claim!.id);
  assert.deepEqual(
    rows.map((r) => [r.seq, r.type, r.origin]),
    [
      [1, 'claim.recorded', 'db'],
      [2, 'claim.locked', 'db'],
      [3, 'claim.judged', 'db'],
      [4, 'claim.corrected', 'db'],
    ],
  );
  assert.deepEqual(rows[0]!.facts, {
    slug,
    authorXUserId: '200',
    deadlineAt: '2026-12-31T23:59:59.000Z',
    sourceKind: 'price_feed',
  });
  assert.deepEqual(rows[1]!.facts, { slug, lockedAt: at(15).toISOString() });
  assert.deepEqual(rows[2]!.facts, {
    slug,
    authorXUserId: '200',
    outcome: 'miss',
    decidedBy: 'human',
  });
  assert.deepEqual(rows[3]!.facts, {
    slug,
    authorXUserId: '200',
    from: 'miss',
    to: 'hit',
    decidedBy: 'human',
    reasonCode: 2,
  });
  const [counts] = await t.sql<{ seq: number; pending: number }[]>`
    select (select event_seq from claims where id = ${claim!.id}) as seq,
           (select count(*)::int from event_pending) as pending`;
  assert.deepEqual(counts, { seq: 4, pending: 8 });

  // Constitution V: ids and enums only. Neither the post's words nor the correction's prose are in any event.
  const all = JSON.stringify(rows.map((r) => r.facts));
  for (const words of ['BTC closes', 'the close was above', 'checked'])
    assert.equal(all.includes(words), false, words);
});

test('a rolled-back change leaves no event, no pending row and no sequence', async () => {
  const claim = await insertClaim(t.sql, 'draft');
  await assert.rejects(
    t.db.transaction(async (tx) => {
      await recordEvent(
        tx,
        claim.id,
        'claim.locked',
        { slug: claim.slug, lockedAt: T0.toISOString() },
        T0,
      );
      throw new Error('the change failed');
    }),
    /the change failed/,
  );
  const [row] = await t.sql<{ seq: number; events: number; pending: number }[]>`
    select (select event_seq from claims where id = ${claim.id}) as seq,
           (select count(*)::int from events) as events,
           (select count(*)::int from event_pending) as pending`;
  assert.deepEqual(row, { seq: 0, events: 0, pending: 0 });
});

test('a deployment with no broker keeps its events and queues none; one broker queues for itself', async () => {
  const claim = await insertClaim(t.sql, 'draft');
  const facts = { slug: claim.slug, lockedAt: T0.toISOString() };
  const named = process.env.EVENT_BROKERS;
  try {
    delete process.env.EVENT_BROKERS; // the droplet
    await t.db.transaction((tx) =>
      recordEvent(tx, claim.id, 'claim.locked', facts, T0),
    );
    process.env.EVENT_BROKERS = 'kafka';
    await t.db.transaction((tx) =>
      recordEvent(tx, claim.id, 'claim.locked', facts, T0),
    );
  } finally {
    process.env.EVENT_BROKERS = named ?? 'kafka,rabbitmq';
  }
  const rows = await t.sql<{ seq: number; brokers: string[] }[]>`
    select e.seq, coalesce(array_agg(p.broker) filter (where p.broker is not null), '{}') as brokers
    from events e left join event_pending p on p.event_id = e.id
    group by e.seq order by e.seq`;
  assert.deepEqual(
    [...rows],
    [
      { seq: 1, brokers: [] },
      { seq: 2, brokers: ['kafka'] },
    ],
  );
});

test('two concurrent writers on one claim get consecutive seqs in commit order', async () => {
  const claim = await insertClaim(t.sql, 'draft');
  const facts = { slug: claim.slug, lockedAt: T0.toISOString() };
  let releaseFirst!: () => void;
  const firstHolds = new Promise<void>((resolve) => (releaseFirst = resolve));
  let firstRecorded!: () => void;
  const recorded = new Promise<void>((resolve) => (firstRecorded = resolve));

  const first = t.db.transaction(async (tx) => {
    const event = await recordEvent(tx, claim.id, 'claim.locked', facts, T0);
    firstRecorded();
    await firstHolds; // holds the claim's row lock until released
    return event;
  });
  await recorded;
  const second = t.db.transaction((tx) =>
    recordEvent(tx, claim.id, 'claim.locked', facts, T0),
  );
  // The second waits on the row lock; give it time to queue, then let the first commit.
  await new Promise((resolve) => setTimeout(resolve, 200));
  releaseFirst();
  const [a, b] = await Promise.all([first, second]);
  assert.deepEqual([a.seq, b.seq], [1, 2]);
  assert.ok(a.pos < b.pos, 'pos follows commit order too');
});

test('facts are checked: a field no contract declares is refused', async () => {
  const claim = await insertClaim(t.sql, 'draft');
  await assert.rejects(
    t.db.transaction((tx) =>
      recordEvent(
        tx,
        claim.id,
        'claim.locked',
        {
          slug: claim.slug,
          lockedAt: T0.toISOString(),
          text: 'post words',
        } as never,
        T0,
      ),
    ),
  );
  assert.equal((await t.sql`select 1 from events`).length, 0);
});
