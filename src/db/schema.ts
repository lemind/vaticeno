// The six tables of specs/001-stage0-contract-core/data-model.md. Triggers and RLS live in hand-written
// migrations (drizzle/0001_triggers.sql, drizzle/0002_rls.sql); the database is the authority.
import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  customType,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  pgView,
  primaryKey,
  real,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';

export const CLAIM_STATUSES = [
  'parsing',
  'needs_info',
  'draft',
  'locked',
  'resolving',
  'resolved',
  'void',
  'rejected',
  'expired',
] as const;
export const REJECT_REASONS = [
  'not_prediction',
  'x_rules',
  'deadline_too_close',
  'deadline_too_far',
  'duplicate',
  'event_not_found',
] as const;
export const RESOLUTION_METHODS = ['price_feed', 'model'] as const;
export const STANCES = ['agree', 'disagree'] as const;
export const SOURCE_KINDS = ['price_feed', 'web'] as const;
export const EVENT_MATCHES = ['yes', 'no', 'unknown', 'not_applicable'] as const;
export const EVIDENCE_BASES = ['record', 'absence'] as const;
export const TRUST_LEVELS = ['primary', 'established', 'weak'] as const;
export const EVIDENCE_SAYS = [
  'hit',
  'miss',
  'pending',
  'irrelevant',
  'entity_gone',
] as const;
export const OUTCOMES = ['hit', 'miss', 'void'] as const;
export const JOB_OUTCOMES = ['ok', 'failed'] as const;
export const RECHECK_FINDING_KINDS = ['differs', 'unsettled'] as const;
export const OUTBOX_STATES = [
  'open',
  'pending',
  'held',
  'sent',
  'no_stake',
  'failed',
] as const;
export const DECIDED_BY = ['evidence', 'arbiter', 'human'] as const;
export const REVIEW_STATUSES = ['final', 'needs_human'] as const;
export const VOID_REASONS = ['insufficient_evidence', 'unresolvable'] as const;
export const COST_PROVIDERS = [
  'gemini',
  'google_search',
  'coinbase',
  'web_fetch',
  'x',
  'tron', // the settlement worker's TRX on Tron (spec 007 FR-007)
] as const;
// feed_* are the content jobs' own operations (spec 002): the daily feed spend cap sums exactly these.
export const COST_OPERATIONS = [
  'normalize',
  'search',
  'judge',
  'arbitrate',
  'fetch',
  'price',
  'feed_read',
  'feed_post',
  'feed_model',
  'thread_read',
  'odds', // the odds command's search (spec 006 FR-007)
  'settle_tx', // one worker transaction on Tron; inserted by settle_rw (0030)
] as const;
export const FEED_COST_OPERATIONS = [
  'feed_read',
  'feed_post',
  'feed_model',
] as const;
export const FEED_KINDS = [
  'repost',
  'quote',
  'original',
  'receipt',
  'digest',
  'record',
  'event',
] as const;
// dry_run: the pick the owner reviews before posting is switched on — recorded, but it holds no slot.
export const FEED_STATUSES = [
  'reserved',
  'posted',
  'failed',
  'dry_run',
  'skipped',
] as const;

// `col IN ('a','b')` for a CHECK constraint; values are our own constants, never user input.
function oneOf(column: AnyPgColumn, values: readonly string[]) {
  return sql`${column} in (${sql.raw(values.map((v) => `'${v}'`).join(', '))})`;
}

const utc = (name: string) => timestamp(name, { withTimezone: true });

export const claims = pgTable(
  'claims',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    slug: text('slug').notNull().unique(),
    sourceTweetId: text('source_tweet_id').notNull().unique(),
    summonTweetId: text('summon_tweet_id').notNull(),
    threadTweetIds: text('thread_tweet_ids')
      .array()
      .notNull()
      .default(sql`'{}'`), // bot replies and fixes: a reply to any of them is a fix
    sourceVersion: text('source_version').notNull(),
    lockedSourceVersion: text('locked_source_version'),
    lockedSourceHash: text('locked_source_hash'),
    authorXUserId: text('author_x_user_id').notNull(),
    contract: jsonb('contract'),
    contractModelId: text('contract_model_id'),
    selfConfidence: real('self_confidence'),
    resolutionMethod: text('resolution_method', { enum: RESOLUTION_METHODS }),
    deadlineAt: utc('deadline_at'),
    status: text('status', { enum: CLAIM_STATUSES }).notNull(),
    rejectReason: text('reject_reason', { enum: REJECT_REASONS }),
    unclear: jsonb('unclear'),
    amendCount: integer('amend_count').notNull().default(0),
    lockAt: utc('lock_at'),
    needsInfoSince: utc('needs_info_since'),
    nextCheckAt: utc('next_check_at'),
    // The verdict reply on X: marked BEFORE posting, never retried (INIT_SPEC §6.7); the posted id after.
    verdictReplyAt: utc('verdict_reply_at'),
    verdictReplyTweetId: text('verdict_reply_tweet_id'),
    // Set with verdictReplyAt when the verdict is deliberately not posted (ADR 014): the audit does not count it owed.
    verdictWithheld: text('verdict_withheld', { enum: ['stopped'] }),
    createdAt: utc('created_at').notNull().defaultNow(),
    // Spec 012 (drizzle/0033): raised with each event written for the claim, under the row lock that orders them.
    eventSeq: integer('event_seq').notNull().default(0),
    // Raised on every update by the `claims_row_version` trigger, whoever writes: the claim page's cache key.
    rowVersion: bigint('row_version', { mode: 'number' }).notNull().default(0),
  },
  (t) => [
    check('claims_status_check', oneOf(t.status, CLAIM_STATUSES)),
    check('claims_reject_reason_check', oneOf(t.rejectReason, REJECT_REASONS)),
    check(
      'claims_resolution_method_check',
      oneOf(t.resolutionMethod, RESOLUTION_METHODS),
    ),
    check('claims_amend_count_check', sql`${t.amendCount} between 0 and 2`),
    check('claims_verdict_withheld_check', sql`${t.verdictWithheld} in ('stopped')`),
    index('claims_due_idx')
      .on(t.nextCheckAt)
      .where(sql`${t.status} in ('locked', 'resolving')`),
    index('claims_draft_lock_idx')
      .on(t.status, t.lockAt)
      .where(sql`${t.status} = 'draft'`),
    index('claims_needs_info_idx')
      .on(t.status, t.needsInfoSince)
      .where(sql`${t.status} = 'needs_info'`),
    index('claims_author_idx').on(t.authorXUserId, t.createdAt.desc()),
  ],
);

export type ClaimRow = typeof claims.$inferSelect;

export const positions = pgTable(
  'positions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    claimId: uuid('claim_id')
      .notNull()
      .references(() => claims.id),
    xUserId: text('x_user_id').notNull(),
    stance: text('stance', { enum: STANCES }).notNull(),
    isAuthor: boolean('is_author').notNull().default(false),
    joinedAt: utc('joined_at').notNull().defaultNow(),
    joinTweetId: text('join_tweet_id').unique(),
  },
  (t) => [
    check('positions_stance_check', oneOf(t.stance, STANCES)),
    unique('positions_claim_user_unique').on(t.claimId, t.xUserId),
    // One author per claim: partial unique index in drizzle/0001_triggers.sql.
  ],
);

export const evidences = pgTable(
  'evidences',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    claimId: uuid('claim_id')
      .notNull()
      .references(() => claims.id),
    runAt: utc('run_at').notNull(),
    sourceKind: text('source_kind', { enum: SOURCE_KINDS }).notNull(),
    basis: text('basis', { enum: EVIDENCE_BASES }).notNull(),
    sourceName: text('source_name').notNull(),
    trustLevel: text('trust_level', { enum: TRUST_LEVELS }).notNull(),
    trustReason: text('trust_reason'),
    resultSummary: text('result_summary'), // the outcome in the judge's own words (e.g. a final score), never page text
    says: text('says', { enum: EVIDENCE_SAYS }).notNull(),
    eventDate: date('event_date'),
    eventStart: utc('event_start'), // when a match began, if the page stated it (in_window, gates.ts)
    // Which event the page itself reported, and whether that is the contract's (004 FR-011, resolve/relevance.ts).
    eventIdentity: jsonb('event_identity').$type<Record<string, unknown>>(),
    eventMatch: text('event_match', { enum: EVENT_MATCHES }),
    value: numeric('value'),
    url: text('url'),
    contentSha256: text('content_sha256'),
    searchQuery: text('search_query'),
    retrievedAt: utc('retrieved_at').notNull(),
    modelId: text('model_id'),
    instructionVersion: text('instruction_version'),
    gates: jsonb('gates').$type<Record<string, boolean | null>>().notNull(), // gate name → result (resolve/gates.ts)
    passed: boolean('passed').notNull(),
    createdAt: utc('created_at').notNull().defaultNow(),
  },
  (t) => [
    check('evidences_source_kind_check', oneOf(t.sourceKind, SOURCE_KINDS)),
    check('evidences_basis_check', oneOf(t.basis, EVIDENCE_BASES)),
    check('evidences_trust_level_check', oneOf(t.trustLevel, TRUST_LEVELS)),
    check('evidences_says_check', oneOf(t.says, EVIDENCE_SAYS)),
    check(
      'evidences_event_match_check',
      sql`${t.eventMatch} is null or ${oneOf(t.eventMatch, EVENT_MATCHES)}`,
    ),
    index('evidences_claim_run_idx').on(t.claimId, t.runAt),
  ],
);

export const resolutions = pgTable(
  'resolutions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    claimId: uuid('claim_id')
      .notNull()
      .unique()
      .references(() => claims.id),
    outcome: text('outcome', { enum: OUTCOMES }),
    decidedBy: text('decided_by', { enum: DECIDED_BY }),
    reviewStatus: text('review_status', { enum: REVIEW_STATUSES }).notNull(),
    voidReason: text('void_reason', { enum: VOID_REASONS }),
    decidingEvidenceId: uuid('deciding_evidence_id').references(() => evidences.id),
    arbiterModelId: text('arbiter_model_id'),
    arbiterNotes: text('arbiter_notes'),
    // Set only when the fast path finalised it (003 FR-015); null in both is today's behaviour.
    verifier: text('verifier'),
    verifierConfidence: real('verifier_confidence'),
    humanNotes: text('human_notes'),
    decidedAt: utc('decided_at'),
    createdAt: utc('created_at').notNull().defaultNow(),
  },
  (t) => [
    check('resolutions_outcome_check', oneOf(t.outcome, OUTCOMES)),
    check('resolutions_decided_by_check', oneOf(t.decidedBy, DECIDED_BY)),
    check('resolutions_review_status_check', oneOf(t.reviewStatus, REVIEW_STATUSES)),
    check('resolutions_void_reason_check', oneOf(t.voidReason, VOID_REASONS)),
    // HIT/MISS must name the evidence that established it; VOID must say why (data-model resolutions).
    check(
      'resolutions_hit_miss_evidence_check',
      sql`${t.outcome} not in ('hit', 'miss') or ${t.decidingEvidenceId} is not null`,
    ),
    check(
      'resolutions_void_reason_required_check',
      sql`(${t.outcome} is not distinct from 'void') = (${t.voidReason} is not null)`,
    ),
    check(
      'resolutions_final_complete_check',
      sql`${t.reviewStatus} <> 'final' or (${t.outcome} is not null and ${t.decidedBy} is not null and ${t.decidedAt} is not null)`,
    ),
    // A final VOID needs a person (008 FR-801). NOT VALID in 0031: rows before 2026-12-03 are kept as published.
    check(
      'resolutions_void_needs_human_check',
      sql`${t.reviewStatus} <> 'final' or ${t.outcome} is distinct from 'void' or ${t.decidedBy} = 'human'`,
    ),
    check(
      'resolutions_verifier_confidence_check',
      sql`${t.verifierConfidence} is null or ${t.verifierConfidence} between 0 and 1`,
    ),
  ],
);

// The published verdict: the final resolution, replaced by its correction (drizzle/0031, ADR 013). Every surface
// that shows, counts or pays on a verdict reads this, never resolutions + corrections itself.
export const publishedVerdicts = pgView('published_verdicts', {
  claimId: uuid('claim_id').notNull(),
  resolutionId: uuid('resolution_id').notNull(),
  outcome: text('outcome', { enum: OUTCOMES }).notNull(),
  decidedOutcome: text('decided_outcome', { enum: OUTCOMES }).notNull(),
  corrected: boolean('corrected').notNull(),
  decidedBy: text('decided_by', { enum: DECIDED_BY }).notNull(),
  decidedAt: utc('decided_at').notNull(),
  voidReason: text('void_reason', { enum: VOID_REASONS }),
  decidingEvidenceId: uuid('deciding_evidence_id'),
  // The correction behind it (0032, spec 011): its id, the contract reason code it carries, who decided it.
  correctionId: uuid('correction_id'),
  chainReason: smallint('chain_reason'),
  correctedBy: text('corrected_by', { enum: DECIDED_BY }),
  // Who decided the published outcome, and when: the correction's when there is one (0035).
  finalDecidedBy: text('final_decided_by', { enum: DECIDED_BY }).notNull(),
  finalDecidedAt: utc('final_decided_at').notNull(),
}).existing();

// A verdict that was wrong is corrected by a new row, never by editing the frozen one (001 FR-035).
export const corrections = pgTable(
  'corrections',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    claimId: uuid('claim_id')
      .notNull()
      .unique()
      .references(() => claims.id),
    fromOutcome: text('from_outcome', { enum: OUTCOMES }).notNull(),
    toOutcome: text('to_outcome', { enum: OUTCOMES }).notNull(),
    reason: text('reason').notNull(),
    decidingEvidenceId: uuid('deciding_evidence_id').references(() => evidences.id),
    decidedBy: text('decided_by', { enum: DECIDED_BY }).notNull(),
    // The contract's reason code a void carries (1 source value, 2 resolver defect, 3 evidence fails the contract).
    // Required on insert and frozen once set, by triggers in drizzle/0032; null only on rows written before it.
    chainReason: smallint('chain_reason'),
    // Set before the reply is sent, the id after it: a correction that may have landed is never resent (§6.7).
    postedAt: utc('posted_at'),
    postedTweetId: text('posted_tweet_id'),
    createdAt: utc('created_at').notNull().defaultNow(),
  },
  (t) => [
    check('corrections_from_check', oneOf(t.fromOutcome, OUTCOMES)),
    check('corrections_to_check', oneOf(t.toOutcome, OUTCOMES)),
    check('corrections_changes_check', sql`${t.fromOutcome} <> ${t.toOutcome}`),
    check('corrections_decided_by_check', oneOf(t.decidedBy, DECIDED_BY)),
    check(
      'corrections_chain_reason_check',
      sql`${t.chainReason} is null or ${t.chainReason} between 1 and 3`,
    ),
  ],
);

export const costEvents = pgTable(
  'cost_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    claimId: uuid('claim_id').references(() => claims.id),
    provider: text('provider', { enum: COST_PROVIDERS }).notNull(),
    operation: text('operation', { enum: COST_OPERATIONS }).notNull(),
    units: integer('units').notNull().default(1),
    usdCost: numeric('usd_cost', { precision: 10, scale: 5 }).notNull(),
    createdAt: utc('created_at').notNull().defaultNow(),
  },
  (t) => [
    check('cost_events_provider_check', oneOf(t.provider, COST_PROVIDERS)),
    check('cost_events_operation_check', oneOf(t.operation, COST_OPERATIONS)),
    index('cost_events_claim_idx').on(t.claimId),
  ],
);

// Sites earn standing by confirming final verdicts; a row starts at the first confirmation (data-model "sources").
export const sources = pgTable(
  'sources',
  {
    domain: text('domain').primaryKey(),
    agreedCount: integer('agreed_count').notNull(),
    firstAgreedAt: utc('first_agreed_at').notNull().defaultNow(),
    lastAgreedAt: utc('last_agreed_at').notNull().defaultNow(),
  },
  (t) => [check('sources_agreed_count_check', sql`${t.agreedCount} >= 1`)],
);

// Authors who sent STOP (constitution IV), until they tag the bot again. Their locked claims still resolve.
export const optOuts = pgTable('opt_outs', {
  xUserId: text('x_user_id').primaryKey(),
  createdAt: utc('created_at').notNull().defaultNow(),
});

// Own-feed posts (spec 002, constitution VI 2.4.0). A row is inserted BEFORE the post goes out: it both
// reserves the day's slot and records that this source post is used, so nothing is ever posted twice.
export const feedQueue = pgTable(
  'feed_queue',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    // Our own writing, queued by the owner — never anyone else's post text (constitution V).
    text: text('text').notNull(),
    position: integer('position').notNull().unique(),
    postedAt: utc('posted_at'),
    createdAt: utc('created_at').notNull().defaultNow(),
    // The day it goes out (005 FR-008); null = any free day, in position order.
    postOn: date('post_on'),
    // An event post's source and when the owner last checked it, never posted (005 FR-008a).
    sourceUrl: text('source_url'),
    checkedOn: date('checked_on'),
    // Its day passed unposted and the owner was alerted; it is never picked again.
    missedAt: utc('missed_at'),
  },
  (t) => [
    check(
      'feed_queue_source_check',
      sql`${t.sourceUrl} is null or (${t.sourceUrl} like 'https://%' and ${t.postOn} is not null and ${t.checkedOn} is not null)`,
    ),
  ],
);

export const feedPosts = pgTable(
  'feed_posts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    kind: text('kind', { enum: FEED_KINDS }).notNull(),
    // Reposts and quote posts share one daily cap (FR-005), and every own post shares one more (005 FR-009),
    // so the group owns the slot, not the kind.
    capGroup: text('cap_group').generatedAlwaysAs(
      sql`case when kind in ('repost', 'quote') then 'pool' when kind in ('original', 'digest', 'record', 'event') then 'original' else kind end`,
    ),
    status: text('status', { enum: FEED_STATUSES }).notNull().default('reserved'),
    day: date('day').notNull(),
    slot: integer('slot'),
    sourcePostId: text('source_post_id'),
    accountId: text('account_id'),
    queueItemId: uuid('queue_item_id').references(() => feedQueue.id),
    postedId: text('posted_id'),
    // Our own derived data about the post, never page or post text: an event's topic, name and date (005 FR-022).
    payload: jsonb('payload'),
    createdAt: utc('created_at').notNull().defaultNow(),
  },
  (t) => [
    check('feed_posts_kind_check', oneOf(t.kind, FEED_KINDS)),
    check('feed_posts_status_check', oneOf(t.status, FEED_STATUSES)),
    // A post X refused frees its slot and keeps its source: never retried, never a lost day (FR-005).
    // A dry-run pick never held a slot at all.
    check(
      'feed_posts_slot_check',
      sql`(${t.status} in ('failed', 'dry_run', 'skipped')) = (${t.slot} is null) and (${t.slot} is null or ${t.slot} >= 1)`,
    ),
    // A repost (a pool one, or a receipt of our verdict reply) creates no post of ours, so it has no posted id.
    check(
      'feed_posts_posted_id_check',
      sql`${t.status} <> 'posted' or ${t.kind} in ('repost', 'receipt') or ${t.postedId} is not null`,
    ),
    check(
      'feed_posts_pool_check',
      sql`${t.kind} not in ('repost', 'quote') or (${t.accountId} is not null and ${t.sourcePostId} is not null)`,
    ),
    check(
      'feed_posts_original_check',
      sql`${t.kind} <> 'original' or ${t.queueItemId} is not null`,
    ),
    check(
      'feed_posts_receipt_check',
      sql`${t.kind} <> 'receipt' or ${t.sourcePostId} is not null`,
    ),
    // Never the same post twice, even from two runs at once: pool posts and receipts are keyed by the
    // post they carry, an owner-written original by its queue item.
    uniqueIndex('feed_posts_source_key')
      .on(t.sourcePostId)
      .where(sql`source_post_id is not null`),
    uniqueIndex('feed_posts_queue_item_key')
      .on(t.queueItemId)
      .where(sql`queue_item_id is not null`),
    // The day's caps: one row per slot. A failed row's slot is null, and nulls never collide.
    unique('feed_posts_slot_unique').on(t.capGroup, t.day, t.slot),
  ],
);

// One row per scheduled job (003 FR-001). `SCHEDULES` in src/jobs/scheduler.ts is the only job list; the
// staleness window is written from the code beside it on every startup.
export const jobState = pgTable(
  'job_state',
  {
    job: text('job').primaryKey(),
    lastStartedAt: utc('last_started_at'),
    lastFinishedAt: utc('last_finished_at'),
    lastOkAt: utc('last_ok_at'),
    lastOutcome: text('last_outcome', { enum: JOB_OUTCOMES }),
    lastErrorTag: text('last_error_tag'),
    // A run skipped because another held the advisory lock. Not an outcome: the lock is normally held by a
    // run that is working, so recording a failure there would report a healthy job as broken.
    lastLockedAt: utc('last_locked_at'),
    consecutiveFailures: integer('consecutive_failures').notNull().default(0),
    staleAfterSeconds: integer('stale_after_seconds').notNull(),
  },
  (t) => [
    check(
      'job_state_outcome_check',
      sql`${t.lastOutcome} is null or ${oneOf(t.lastOutcome, JOB_OUTCOMES)}`,
    ),
    check('job_state_stale_after_check', sql`${t.staleAfterSeconds} > 0`),
  ],
);

// A verdict the weekly recheck decides differently, kept until a correction answers it (003 FR-007a).
export const recheckFindings = pgTable(
  'recheck_findings',
  {
    claimId: uuid('claim_id')
      .primaryKey()
      .references(() => claims.id),
    foundAt: utc('found_at').notNull(),
    lastSeenAt: utc('last_seen_at').notNull(),
    publishedOutcome: text('published_outcome', { enum: OUTCOMES }).notNull(),
    recheckOutcome: text('recheck_outcome', { enum: OUTCOMES }),
    kind: text('kind', { enum: RECHECK_FINDING_KINDS }).notNull(),
    clearedAt: utc('cleared_at'),
  },
  (t) => [
    check('recheck_findings_published_check', oneOf(t.publishedOutcome, OUTCOMES)),
    check(
      'recheck_findings_recheck_check',
      sql`${t.recheckOutcome} is null or ${oneOf(t.recheckOutcome, OUTCOMES)}`,
    ),
    check('recheck_findings_kind_check', oneOf(t.kind, RECHECK_FINDING_KINDS)),
    check(
      'recheck_findings_differs_check',
      sql`(${t.kind} = 'differs') = (${t.recheckOutcome} is not null)`,
    ),
  ],
);

// One row per locked price-feed claim: its open authorization, then its settlement. The whole interface
// between Node and the settlement worker (003 FR-027, data-model → settlement_outbox).
export const settlementOutbox = pgTable(
  'settlement_outbox',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    claimId: uuid('claim_id')
      .notNull()
      .references(() => claims.id),
    // Chain id as text: one row per claim per network (FR-036d, 0023).
    network: text('network').notNull(),
    claimHash: text('claim_hash'),
    openAuthorization: text('open_authorization'),
    authorizedUntil: utc('authorized_until'),
    outcome: text('outcome', { enum: OUTCOMES }),
    state: text('state', { enum: OUTBOX_STATES }).notNull().default('open'),
    attempts: integer('attempts').notNull().default(0),
    txReferences: text('tx_references')
      .array()
      .notNull()
      .default(sql`'{}'`),
    lastError: text('last_error'),
    createdAt: utc('created_at').notNull().defaultNow(),
    sentAt: utc('sent_at'),
    // Any stake on the claim matched, read from the chain by the worker once the deadline passed (0026):
    // null until then. Node pays for a second read of the verdict only when it is true.
    matched: boolean('matched'),
    // The claim's stake list read in full at a finalized block past its deadline (spec 012, drizzle/0033).
    stakesListedAt: utc('stakes_listed_at'),
  },
  (t) => [
    check(
      'settlement_outbox_outcome_check',
      sql`${t.outcome} is null or ${oneOf(t.outcome, OUTCOMES)}`,
    ),
    check('settlement_outbox_state_check', oneOf(t.state, OUTBOX_STATES)),
    check(
      'settlement_outbox_outcome_state_check',
      sql`(${t.state} = 'open') = (${t.outcome} is null)`,
    ),
    check(
      'settlement_outbox_authorization_pair_check',
      sql`(${t.openAuthorization} is null) = (${t.authorizedUntil} is null)`,
    ),
    check('settlement_outbox_attempts_check', sql`${t.attempts} >= 0`),
    check('settlement_outbox_network_check', sql`${t.network} ~ '^[0-9]+(-usdt)?$'`),
    unique('settlement_outbox_claim_network_unique').on(t.claimId, t.network),
  ],
);

// Each network's chain state, written by its settlement worker every pass, read by the status page (FR-022c).
// The X handle as a display cache, never identity (INIT_SPEC §3): the newest one a mentions read returned.
export const xHandles = pgTable(
  'x_handles',
  {
    xUserId: text('x_user_id').primaryKey(),
    handle: text('handle').notNull(),
    seenAt: utc('seen_at').notNull(),
  },
  (t) => [
    check('x_handles_handle_check', sql`${t.handle} ~ '^[A-Za-z0-9_]{1,15}$'`),
  ],
);

export const networkHealth = pgTable(
  'network_health',
  {
    network: text('network').primaryKey(),
    oracleGasWei: numeric('oracle_gas_wei').notNull(),
    escrowUsdc: numeric('escrow_usdc').notNull(),
    owedUsdc: numeric('owed_usdc').notNull(),
    backlog: integer('backlog').notNull(),
    oldestBacklogAt: utc('oldest_backlog_at'),
    lastSettledAt: utc('last_settled_at'),
    readAt: utc('read_at').notNull(),
  },
  (t) => [
    check('network_health_network_check', sql`${t.network} ~ '^[0-9]+(-usdt)?$'`),
    check('network_health_backlog_check', sql`${t.backlog} >= 0`),
  ],
);

// One link reply per claim, one refusal per reason; written before the reply goes (003 FR-038).
export const WAGER_REPLY_KINDS = [
  'link',
  'not_locked',
  'not_price',
  'closed',
] as const;
export type WagerReplyKind = (typeof WAGER_REPLY_KINDS)[number];

export const wagerReplies = pgTable(
  'wager_replies',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    claimId: uuid('claim_id')
      .notNull()
      .references(() => claims.id),
    kind: text('kind', { enum: WAGER_REPLY_KINDS }).notNull(),
    mentionId: text('mention_id').notNull(),
    createdAt: utc('created_at').notNull().defaultNow(),
  },
  (t) => [
    unique('wager_replies_claim_kind_unique').on(t.claimId, t.kind),
    check('wager_replies_kind_check', oneOf(t.kind, WAGER_REPLY_KINDS)),
  ],
);

// What the local verifier would have concluded, next to what the paid model did (003 FR-016). Insert-only.
export const verifierShadow = pgTable(
  'verifier_shadow',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    claimId: uuid('claim_id')
      .notNull()
      .references(() => claims.id),
    resolutionId: uuid('resolution_id').references(() => resolutions.id),
    model: text('model').notNull(),
    wouldFinalise: boolean('would_finalise').notNull(),
    wouldOutcome: text('would_outcome', { enum: ['hit', 'miss'] }),
    minConfidence: real('min_confidence'),
    paidOutcome: text('paid_outcome', { enum: OUTCOMES }),
    errorTag: text('error_tag'),
    latencyMs: integer('latency_ms'),
    createdAt: utc('created_at').notNull().defaultNow(),
  },
  (t) => [
    check(
      'verifier_shadow_would_outcome_check',
      sql`${t.wouldOutcome} is null or ${t.wouldOutcome} in ('hit', 'miss')`,
    ),
    check(
      'verifier_shadow_paid_outcome_check',
      sql`${t.paidOutcome} is null or ${oneOf(t.paidOutcome, OUTCOMES)}`,
    ),
    check(
      'verifier_shadow_min_confidence_check',
      sql`${t.minConfidence} is null or ${t.minConfidence} between 0 and 1`,
    ),
    check(
      'verifier_shadow_outcome_when_finalising_check',
      sql`${t.wouldFinalise} = (${t.wouldOutcome} is not null)`,
    ),
    index('verifier_shadow_claim_idx').on(t.claimId, t.createdAt),
  ],
);

// A person's check of a shadow claim's outcome, so the go-live count rests on more than our resolver (SC-005).
export const outcomeConfirmations = pgTable(
  'outcome_confirmations',
  {
    claimId: uuid('claim_id')
      .primaryKey()
      .references(() => claims.id),
    outcome: text('outcome', { enum: OUTCOMES }).notNull(),
    eventKey: text('event_key').notNull(),
    confirmedAt: utc('confirmed_at').notNull().defaultNow(),
  },
  (t) => [check('outcome_confirmations_outcome_check', oneOf(t.outcome, OUTCOMES))],
);

// The referee's voids of stakes whose verdict was corrected inside the hold (spec 011, drizzle/0032). Written by the
// settlement worker only; one per stake per contract.
export const stakeVoids = pgTable(
  'stake_voids',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    network: text('network').notNull(),
    escrow: text('escrow').notNull(),
    stakeId: text('stake_id').notNull(),
    claimId: uuid('claim_id')
      .notNull()
      .references(() => claims.id),
    correctionId: uuid('correction_id')
      .notNull()
      .references(() => corrections.id),
    chainReason: smallint('chain_reason').notNull(),
    state: text('state', { enum: ['sending', 'sent', 'late'] })
      .notNull()
      .default('sending'),
    txReferences: text('tx_references')
      .array()
      .notNull()
      .default(sql`'{}'`),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    createdAt: utc('created_at').notNull().defaultNow(),
    finishedAt: utc('finished_at'),
  },
  (t) => [unique('stake_voids_stake_unique').on(t.network, t.escrow, t.stakeId)],
);

// Spec 012 (drizzle/0033, data-model.md): every fact once, in Postgres first; the publisher sends it on.
export const EVENT_TYPES = [
  'claim.recorded',
  'claim.locked',
  'claim.judged',
  'claim.corrected',
  'stake.matched',
  'stake.settled',
  'stake.paid',
  'stake.voided',
  'stake.refunded',
  'stake.expired',
] as const;
export const BROKERS = ['kafka', 'rabbitmq'] as const;

// The origin CHECK (db events carry no chain columns, chain events all of them) lives in the migration.
export const events = pgTable(
  'events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    pos: bigint('pos', { mode: 'number' }).generatedAlwaysAsIdentity().notNull(),
    claimId: uuid('claim_id')
      .notNull()
      .references(() => claims.id),
    seq: integer('seq').notNull(),
    type: text('type', { enum: EVENT_TYPES }).notNull(),
    origin: text('origin', { enum: ['db', 'chain'] }).notNull(),
    schemaVersion: smallint('schema_version').notNull().default(1),
    facts: jsonb('facts').notNull(),
    occurredAt: utc('occurred_at'),
    observedAt: utc('observed_at').notNull().defaultNow(),
    network: text('network'),
    contract: text('contract'),
    stakeId: numeric('stake_id', { precision: 78, scale: 0 }),
    observedBlockNumber: bigint('observed_block_number', { mode: 'number' }),
    observedBlockHash: text('observed_block_hash'),
  },
  (t) => [
    unique('events_pos_unique').on(t.pos),
    unique('events_claim_seq_unique').on(t.claimId, t.seq),
    check('events_seq_check', sql`${t.seq} >= 1`),
    check('events_type_check', oneOf(t.type, EVENT_TYPES)),
    uniqueIndex('events_chain_state_unique')
      .on(t.network, t.contract, t.stakeId, t.type)
      .where(sql`${t.origin} = 'chain'`),
  ],
);

export const eventDeliveries = pgTable(
  'event_deliveries',
  {
    eventId: uuid('event_id')
      .notNull()
      .references(() => events.id),
    broker: text('broker', { enum: BROKERS }).notNull(),
    status: text('status', { enum: ['delivered', 'not_applicable'] }).notNull(),
    deliveredAt: utc('delivered_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'event_deliveries_pkey', columns: [t.eventId, t.broker] }),
    check('event_deliveries_broker_check', oneOf(t.broker, BROKERS)),
    check(
      'event_deliveries_status_check',
      sql`${t.status} in ('delivered', 'not_applicable')`,
    ),
  ],
);

// What each broker has not been sent yet; `pos` copied so the publisher reads this table alone, in order.
export const eventPending = pgTable(
  'event_pending',
  {
    eventId: uuid('event_id')
      .notNull()
      .references(() => events.id),
    broker: text('broker', { enum: BROKERS }).notNull(),
    pos: bigint('pos', { mode: 'number' }).notNull(),
  },
  (t) => [
    primaryKey({ name: 'event_pending_pkey', columns: [t.broker, t.pos] }),
    unique('event_pending_event_broker_unique').on(t.eventId, t.broker),
    check('event_pending_broker_check', oneOf(t.broker, BROKERS)),
  ],
);

// Each reader's ledger, written in the transaction of its effect.
export const processedEvents = pgTable(
  'processed_events',
  {
    reader: text('reader').notNull(),
    eventId: uuid('event_id').notNull(),
    claimId: uuid('claim_id').notNull(),
    seq: integer('seq').notNull(),
    outcome: text('outcome', { enum: ['applied', 'rejected'] })
      .notNull()
      .default('applied'),
    processedAt: utc('processed_at').notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: 'processed_events_pkey', columns: [t.reader, t.eventId] }),
    check(
      'processed_events_outcome_check',
      sql`${t.outcome} in ('applied', 'rejected')`,
    ),
    index('processed_events_claim_seq_idx').on(t.reader, t.claimId, t.seq.desc()),
  ],
);

// A queue task's attempts and dead letter, counted here, never by the broker (research R12).
export const taskAttempts = pgTable(
  'task_attempts',
  {
    taskId: uuid('task_id').primaryKey(),
    queue: text('queue', { enum: ['feed.post'] }).notNull(),
    attempts: smallint('attempts').notNull().default(0),
    lastError: text('last_error'),
    deadAt: utc('dead_at'),
  },
  (t) => [
    check('task_attempts_queue_check', sql`${t.queue} in ('feed.post')`),
    check('task_attempts_attempts_check', sql`${t.attempts} >= 0`),
  ],
);

export const statsV1Author = pgTable('stats_v1_author', {
  authorXUserId: text('author_x_user_id').primaryKey(),
  hits: integer('hits').notNull().default(0),
  misses: integer('misses').notNull().default(0),
  voids: integer('voids').notNull().default(0),
  corrected: integer('corrected').notNull().default(0),
  updatedAt: utc('updated_at').notNull().defaultNow(),
});

export const statsV1Daily = pgTable('stats_v1_daily', {
  day: date('day').primaryKey(),
  recorded: integer('recorded').notNull().default(0),
  judged: integer('judged').notNull().default(0),
  corrected: integer('corrected').notNull().default(0),
  stakesMatched: integer('stakes_matched').notNull().default(0),
  stakesSettled: integer('stakes_settled').notNull().default(0),
  stakesPaid: integer('stakes_paid').notNull().default(0),
  stakesVoided: integer('stakes_voided').notNull().default(0),
  stakesRefunded: integer('stakes_refunded').notNull().default(0),
  stakesExpired: integer('stakes_expired').notNull().default(0),
});

// The settlement worker's watch list: bounded, fair batches, least recently read first (FR-1203).
export const stakeWatch = pgTable(
  'stake_watch',
  {
    network: text('network').notNull(),
    contract: text('contract').notNull(),
    stakeId: numeric('stake_id', { precision: 78, scale: 0 }).notNull(),
    claimId: uuid('claim_id')
      .notNull()
      .references(() => claims.id),
    lastReadAt: utc('last_read_at'),
    doneAt: utc('done_at'),
  },
  (t) => [
    primaryKey({
      name: 'stake_watch_pkey',
      columns: [t.network, t.contract, t.stakeId],
    }),
    check('stake_watch_contract_check', sql`${t.contract} = lower(${t.contract})`),
    index('stake_watch_due_idx')
      .on(t.lastReadAt.asc().nullsFirst())
      .where(sql`${t.doneAt} is null`),
  ],
);

// The bot's memory (spec 012 FR-1224, data-model.md): the `.state/` files' fields, one for one. RLS on, no policies.
const bytea = customType<{ data: Buffer }>({ dataType: () => 'bytea' });

export const ingestState = pgTable(
  'ingest_state',
  {
    id: smallint('id').primaryKey().default(1),
    mentionsSinceId: text('mentions_since_id'),
    lastSuccessfulPollAt: utc('last_successful_poll_at'),
    failingTweetId: text('failing_tweet_id'),
    failingAttempts: smallint('failing_attempts'),
    failingNextAt: utc('failing_next_at'),
    updatedAt: utc('updated_at').notNull().defaultNow(),
  },
  (t) => [
    check('ingest_state_one_row_check', sql`${t.id} = 1`),
    check(
      'ingest_state_failing_check',
      sql`(${t.failingTweetId} is null) = (${t.failingAttempts} is null) and (${t.failingTweetId} is not null or ${t.failingNextAt} is null) and (${t.failingAttempts} is null or ${t.failingAttempts} >= 1)`,
    ),
  ],
);

export const repliedMentions = pgTable(
  'replied_mentions',
  {
    tweetId: text('tweet_id').primaryKey(),
    pos: bigint('pos', { mode: 'number' }).generatedAlwaysAsIdentity().notNull(),
    repliedAt: utc('replied_at').notNull().defaultNow(),
  },
  (t) => [index('replied_mentions_pos_idx').on(t.pos)],
);

export const replyLog = pgTable('reply_log', {
  id: bigint('id', { mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(),
  authorXUserId: text('author_x_user_id').notNull(),
  at: utc('at').notNull(),
});

export const mentionStops = pgTable('mention_stops', {
  authorXUserId: text('author_x_user_id').primaryKey(),
  conversationId: text('conversation_id').notNull(),
  stoppedAt: utc('stopped_at').notNull().defaultNow(),
});

export const pendingQuotes = pgTable(
  'pending_quotes',
  {
    tweetId: text('tweet_id').primaryKey(),
    pos: bigint('pos', { mode: 'number' }).generatedAlwaysAsIdentity().notNull(),
    authorXUserId: text('author_x_user_id').notNull(),
    attempts: smallint('attempts').notNull(),
    nextAt: utc('next_at').notNull(),
    quoteTopic: text('quote_topic'),
    conversationId: text('conversation_id'),
  },
  (t) => [check('pending_quotes_attempts_check', sql`${t.attempts} >= 0`)],
);

export const xToken = pgTable(
  'x_token',
  {
    id: smallint('id').primaryKey().default(1),
    ciphertext: bytea('ciphertext').notNull(),
    iv: bytea('iv').notNull(),
    authTag: bytea('auth_tag').notNull(),
    keyId: smallint('key_id').notNull(),
    expiresAt: utc('expires_at').notNull(),
    updatedAt: utc('updated_at').notNull().defaultNow(),
  },
  (t) => [
    check('x_token_one_row_check', sql`${t.id} = 1`),
    check('x_token_iv_check', sql`octet_length(${t.iv}) = 12`),
    check('x_token_auth_tag_check', sql`octet_length(${t.authTag}) = 16`),
  ],
);
