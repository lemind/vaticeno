// Integration-test database: a fresh, fully migrated database per test file, dropped afterwards.
import { readPost } from '../../src/lifecycle/post-text.js';
import { randomInt } from 'node:crypto';
import type { Sql } from 'postgres';
import type { Db } from '../../src/db/client.js';
import { createScratchDb } from '../../src/db/scratch.js';
import type { ClaimStatus } from '../../src/lifecycle/transitions.js';
import { randomSlug } from '../../src/contract/slug.js';

export type TestDb = {
  url: string;
  db: Db;
  sql: Sql;
  locks: Sql;
  truncateAll: () => Promise<void>;
  close: () => Promise<void>;
};

export async function setupTestDb(): Promise<TestDb> {
  // Events queue for both brokers, as in the cluster; unset, as on the droplet, they queue for none (record.ts).
  process.env.EVENT_BROKERS ??= 'kafka,rabbitmq';
  const adminUrl = process.env.DATABASE_URL;
  if (!adminUrl)
    throw new Error(
      'DATABASE_URL is required for integration tests (docker compose up -d)',
    );
  const { url, db, sql, locks, close } = await createScratchDb(
    adminUrl,
    'vaticeno_test',
  );
  return {
    url,
    db,
    sql,
    locks,
    // TRUNCATE does not fire the row-level insert-only triggers.
    truncateAll: async () => {
      await sql`truncate x_token, pending_quotes, mention_stops, reply_log, replied_mentions, ingest_state, stake_watch, stats_v1_daily, stats_v1_author, task_attempts, processed_events, event_pending, event_deliveries, events, stake_alerts, stake_voids, feed_posts, feed_queue, opt_outs, sources, cost_events, recheck_findings, wager_replies, verifier_shadow, outcome_confirmations, settlement_outbox, corrections, resolutions, evidences, positions, claims`;
    },
    close,
  };
}

export const VALID_CONTRACT = {
  subject: 'BTC',
  criterion: 'BTC-USD daily close above 150000',
  deadline_at: '2026-12-31T23:59:59Z',
  source: {
    name: 'Coinbase BTC-USD daily candles',
    kind: 'crypto_price',
    locator: 'https://api.exchange.coinbase.com/products/BTC-USD/candles',
    scope: 'BTC-USD',
    entity_id: 'BTC-USD',
    absence_is_meaningful: false,
    fallback: 'same_issuer_only',
  },
  negative_condition: 'no daily close above 150000 in the window',
  resolution_method: 'price_feed',
  price: {
    provider: 'coinbase',
    product_id: 'BTC-USD',
    comparison: 'CLOSE_ABOVE',
    threshold: 150000,
    window_mode: 'any_time_before',
  },
};

// Statuses a claim may be born with; the others are reached through the Lifecycle.
const PATH_TO: Partial<Record<ClaimStatus, ClaimStatus[]>> = {
  locked: ['locked'],
  resolving: ['locked', 'resolving'],
  resolved: ['locked', 'resolving', 'resolved'],
  void: ['locked', 'resolving', 'void'],
  expired: ['expired'],
};

export type ClaimRow = { id: string; slug: string; status: ClaimStatus };

export async function insertClaim(
  sql: Sql,
  status: ClaimStatus = 'draft',
  overrides: Record<string, unknown> = {},
): Promise<ClaimRow> {
  const bornAs = PATH_TO[status] ? 'draft' : status;
  const withContract = bornAs === 'draft';
  const row = {
    slug: randomSlug(6),
    source_tweet_id: String(randomInt(1e12, 9e12)),
    summon_tweet_id: String(randomInt(1e12, 9e12)),
    source_version: 'v1',
    author_x_user_id: '200',
    status: bornAs,
    contract: withContract ? JSON.stringify(VALID_CONTRACT) : null,
    resolution_method: withContract ? 'price_feed' : null,
    deadline_at: withContract ? VALID_CONTRACT.deadline_at : null,
    lock_at: withContract ? '2026-09-29T12:15:00Z' : null,
    ...overrides,
  };
  const [claim] = await sql<
    ClaimRow[]
  >`insert into claims ${sql(row)} returning id, slug, status`;
  for (const next of PATH_TO[status] ?? []) {
    await sql`update claims set status = ${next} where id = ${claim!.id}`;
  }
  return { ...claim!, status };
}

export async function insertPosition(
  sql: Sql,
  claimId: string,
  overrides: Record<string, unknown> = {},
): Promise<{ id: string }> {
  const row = {
    claim_id: claimId,
    x_user_id: '200',
    stance: 'agree',
    is_author: true,
    ...overrides,
  };
  const [position] = await sql<
    { id: string }[]
  >`insert into positions ${sql(row)} returning id`;
  return position!;
}

export async function insertEvidence(
  sql: Sql,
  claimId: string,
  overrides: Record<string, unknown> = {},
): Promise<{ id: string }> {
  const row = {
    claim_id: claimId,
    run_at: '2027-01-01T01:00:00Z',
    source_kind: 'price_feed',
    basis: 'record',
    source_name: 'coinbase',
    trust_level: 'primary',
    says: 'hit',
    retrieved_at: '2027-01-01T01:00:00Z',
    gates: JSON.stringify({
      trusted: true,
      in_window: true,
      final: true,
      independent: true,
    }),
    passed: true,
    ...overrides,
  };
  const [evidence] = await sql<
    { id: string }[]
  >`insert into evidences ${sql(row)} returning id`;
  return evidence!;
}

// A post as Stage 0 and these tests write it: no X reply prefix (spec 010, ADR 012).
export const asPost = (text: string) => readPost(text, 0, 'vaticeno');

// A resolution written before 0031 (spec 010): a final VOID with no person behind it. The rule is NOT VALID in
// production, so such rows exist there; here the row is written the same way, then the rule comes back unvalidated.
export async function insertLegacyResolution(
  sql: Sql,
  row: Record<string, unknown>,
) {
  await sql`alter table resolutions drop constraint resolutions_void_needs_human_check`;
  await sql`insert into resolutions ${sql(row)}`;
  await sql`alter table resolutions add constraint resolutions_void_needs_human_check check (review_status <> 'final' or outcome is distinct from 'void' or decided_by = 'human') not valid`;
}
