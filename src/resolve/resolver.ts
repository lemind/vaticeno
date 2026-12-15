// Resolver service: due claims → evidence → rule table → one resolution per claim (data-model
// "resolutions", "Resolver schedule"). An outage is never a verdict (constitution III).
import { and, asc, count, eq, inArray, lte, min, sql } from 'drizzle-orm';
import { type Contract, ContractSchema } from '../contract/schema.js';
import type { Db } from '../db/client.js';
import { recordCosts } from '../db/costs.js';
import {
  type ClaimRow,
  claims,
  costEvents,
  evidences,
  resolutions,
} from '../db/schema.js';
import { type Coinbase, FeedUnavailable } from '../feeds/coinbase.js';
import {
  type CallCost,
  type LlmClient,
  LlmSchemaError,
  LlmUnavailable,
} from '../llm/client.js';
import { arbitrate } from '../llm/judges.js';
import { CLAIM_BUDGET_USD } from '../llm/prices.js';
import { recordEvent } from '../events/record.js';
import { log } from '../log.js';
import { alert, captureError } from '../observe.js';
import { decideResolution, type Decision } from './decide.js';
import { type PageFetcher, SourceUnavailable } from './fetch.js';
import { runGates } from './gates.js';
import { recordShadow } from './shadow.js';
import type { ScoreEvidence } from './verifier.js';
import { type UserLookup, followerReadFromProfile } from '../contract/x-profile.js';
import { type FollowerReader, gatherFollowerEvidence } from './follower-evidence.js';
import { gatherPriceEvidence } from './price-evidence.js';
import { knownSources, recordSourceStanding } from './sources.js';
import { gatherWebEvidence, type GatheredItem } from './web-evidence.js';

export type ResolverDeps = {
  db: Db;
  llm: LlmClient;
  coinbase: Coinbase;
  fetchPage: PageFetcher;
  judgeModelA: string;
  judgeModelB: string;
  arbiterModel: string;
  judgeVersion?: string; // default JUDGE_VERSION; the seeds replay with SEEDS_JUDGE_VERSION
  // Follower-count claims (004 T420); absent → they wait as an outage. A re-judge also names the account from the post.
  x?: Partial<
    FollowerReader & UserLookup & { getTweet(id: string): Promise<{ text: string }> }
  >;
  botHandle?: string;
  normalizerModel?: string; // a re-judge re-runs the fixture check for a contract locked without a kickoff (004 T421)
  verifier?: ScoreEvidence; // VERIFIER_MODE=shadow: asked after the decision, recorded, ignored (003 FR-016)
};

export type ClaimRunOutcome =
  'final' | 'needs_human' | 'waiting' | 'outage' | 'failed';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const MAX_CLAIMS_PER_RUN = 50;
const OUTAGE_LIMIT_MS = 30 * DAY_MS;

let lastRunAt: Date | null = null;
export const lastResolverRunAt = () => lastRunAt; // for /healthz (one process)

// Claims the resolver may look at now: locked/resolving, due, and no resolution yet (needs_human has one).
export const dueClaims = (now: Date) =>
  and(
    inArray(claims.status, ['locked', 'resolving']),
    lte(claims.nextCheckAt, now),
    sql`not exists (select 1 from ${resolutions} r where r.claim_id = ${claims.id})`,
  );

// What /healthz reports about the resolver's queue (contracts/http.md).
export async function resolverHealth(db: Db, now: Date) {
  const [[due], [human]] = await Promise.all([
    db
      .select({ n: count(), oldest: min(claims.nextCheckAt) })
      .from(claims)
      .where(dueClaims(now)),
    db
      .select({ n: count() })
      .from(resolutions)
      .where(eq(resolutions.reviewStatus, 'needs_human')),
  ]);
  const oldest = due?.oldest ? new Date(due.oldest) : null;
  return {
    claims_due: due?.n ?? 0,
    oldest_due_age_min: oldest
      ? Math.floor((now.getTime() - oldest.getTime()) / 60_000)
      : null,
    needs_human: human?.n ?? 0,
    last_resolver_run_at: lastRunAt?.toISOString() ?? null,
  };
}

export async function resolveDueClaims(
  deps: ResolverDeps,
  now: Date,
): Promise<Record<ClaimRunOutcome, number>> {
  const due = await deps.db
    .select()
    .from(claims)
    .where(dueClaims(now))
    .orderBy(asc(claims.nextCheckAt))
    .limit(MAX_CLAIMS_PER_RUN);

  const summary: Record<ClaimRunOutcome, number> = {
    final: 0,
    needs_human: 0,
    waiting: 0,
    outage: 0,
    failed: 0,
  };
  for (const claim of due) {
    let outcome: ClaimRunOutcome;
    try {
      outcome = await resolveClaim(deps, claim, now);
    } catch (error) {
      // One broken claim never stops the others; it is retried on the next run.
      captureError(error, {
        event: 'resolver.claim_failed',
        claim_id: claim.id,
        slug: claim.slug,
      });
      await deps.db
        .update(claims)
        .set({ nextCheckAt: new Date(now.getTime() + HOUR_MS) })
        .where(eq(claims.id, claim.id));
      outcome = 'failed';
    }
    summary[outcome]++;
  }
  lastRunAt = now;
  log('info', 'resolver run', {
    event: 'resolver.run',
    due: due.length,
    ...summary,
  });
  return summary;
}

// The evidence a contract needs: the feed answers for itself, anything else is searched and judged. One
// place, so a re-judge cannot take the other path (review 2026-10-13).
export async function gatherEvidence(
  deps: ResolverDeps,
  contract: Contract,
  window: { lockAt: Date; deadlineAt: Date },
  now: Date,
  costs: CallCost[],
): Promise<GatheredItem[]> {
  if (contract.resolution_method === 'price_feed' && contract.price) {
    const { draft, value, contentSha256 } = await gatherPriceEvidence(
      deps.coinbase,
      contract.price,
      window,
      now,
    );
    const { gates, passed } = runGates(draft, {
      ...window,
      absenceIsMeaningful: false,
    });
    return [
      {
        draft,
        gates,
        passed,
        value,
        sourceName: 'coinbase',
        trustReason: null,
        contentSha256,
        searchQuery: null,
        modelId: null,
        instructionVersion: null,
        pageText: '',
      },
    ];
  }
  if (contract.followers) {
    const { draft, value, resultSummary, contentSha256 } =
      await gatherFollowerEvidence(
        deps.x?.getFollowerCount ? (deps.x as FollowerReader) : undefined,
        contract.followers,
        contract.source.locator,
        window.deadlineAt,
        now,
        costs,
      );
    const { gates, passed } = runGates(draft, {
      ...window,
      absenceIsMeaningful: false,
    });
    return [
      {
        draft,
        gates,
        passed,
        value,
        sourceName: 'x.com',
        trustReason: "the account's own profile, read from the X API",
        resultSummary,
        contentSha256,
        searchQuery: null,
        modelId: null,
        instructionVersion: null,
        pageText: '',
      },
    ];
  }
  return gatherWebEvidence(
    deps,
    contract,
    window,
    now,
    await knownSources(deps.db),
    costs,
  );
}

// What a claim has cost so far, against the per-claim ceiling (INIT_SPEC §9). Loud, never blocking.
export async function checkBudget(
  db: Db,
  claim: { id: string; slug: string },
): Promise<void> {
  const [row] = await db
    .select({ usd: sql<string>`coalesce(sum(${costEvents.usdCost}), 0)` })
    .from(costEvents)
    .where(eq(costEvents.claimId, claim.id));
  const usd = Number(row?.usd ?? 0);
  if (usd > CLAIM_BUDGET_USD)
    alert('claim.over_budget', {
      claim_id: claim.id,
      slug: claim.slug,
      usd_cost: usd,
    });
}

// One run's evidence, written once and never updated (data-model evidences). Shared with the re-judge of a
// claim already settled, which writes a new run and no resolution (004 T415a).
export async function storeEvidence(
  db: Db,
  claimId: string,
  items: readonly GatheredItem[],
  costs: CallCost[],
  now: Date,
) {
  return db.transaction(async (tx) => {
    const rows = await tx
      .insert(evidences)
      .values(
        items.map((item) => ({
          claimId,
          runAt: now,
          sourceKind: item.draft.sourceKind,
          basis: item.draft.basis,
          sourceName: item.sourceName,
          trustLevel: item.draft.trustLevel,
          trustReason: item.trustReason,
          resultSummary: item.resultSummary ?? null,
          says: item.draft.says,
          eventDate: item.draft.eventDate,
          eventStart:
            item.draft.eventStart && !Number.isNaN(Date.parse(item.draft.eventStart))
              ? new Date(item.draft.eventStart)
              : null,
          eventIdentity: item.eventIdentity ?? null,
          eventMatch: item.draft.eventMatch,
          value: item.value?.toString() ?? null,
          url: item.draft.url,
          contentSha256: item.contentSha256,
          searchQuery: item.searchQuery,
          retrievedAt: item.draft.retrievedAt,
          modelId: item.modelId,
          instructionVersion: item.instructionVersion,
          gates: item.gates,
          passed: item.passed,
        })),
      )
      .returning({ id: evidences.id });
    await recordCosts(tx, withClaim(costs, claimId));
    return rows;
  });
}

export async function resolveClaim(
  deps: ResolverDeps,
  claim: ClaimRow,
  now: Date,
): Promise<ClaimRunOutcome> {
  const { db } = deps;
  if (
    !claim.lockAt ||
    !claim.deadlineAt ||
    now.getTime() <= claim.deadlineAt.getTime()
  )
    return 'waiting';
  const contract = ContractSchema.parse(claim.contract);
  const window = { lockAt: claim.lockAt, deadlineAt: claim.deadlineAt };
  if (claim.status === 'locked') {
    await db
      .update(claims)
      .set({ status: 'resolving' })
      .where(and(eq(claims.id, claim.id), eq(claims.status, 'locked')));
  }

  const costs: CallCost[] = [];
  let items: GatheredItem[];
  let read = contract; // what is read; the locked contract still speaks in the verdict
  try {
    const lookup = deps.x?.getUserByUsername ? (deps.x as UserLookup) : undefined;
    read = await followerReadFromProfile(lookup, contract, costs);
    items = await gatherEvidence(deps, read, window, now, costs);
  } catch (error) {
    if (!isOutage(error)) throw error;
    if (error instanceof LlmSchemaError) costs.push(...error.costs);
    return waitAfterOutage(db, claim, costs, now, error);
  }

  // Write this run's evidence (insert-only), then decide over all runs.
  const inserted = await storeEvidence(db, claim.id, items, costs, now);
  const byId = new Map(inserted.map((row, i) => [row.id, items[i]!]));

  const history = await db
    .select({
      id: evidences.id,
      runAt: evidences.runAt,
      trustLevel: evidences.trustLevel,
      says: evidences.says,
      basis: evidences.basis,
      passed: evidences.passed,
      gates: evidences.gates,
    })
    .from(evidences)
    .where(eq(evidences.claimId, claim.id));
  const rows = history.map(({ gates, ...row }) => ({
    ...row,
    quoteFound: gates.quote_found ?? null,
  }));
  const decision = decideResolution(rows, now, claim.deadlineAt);
  const outcome = await applyDecision(
    deps,
    claim,
    contract,
    window,
    decision,
    byId,
    now,
  );
  if (deps.verifier && outcome !== 'outage' && isWebContract(read)) {
    try {
      await recordShadow(db, deps.verifier, claim.id, contract, items);
    } catch (error) {
      // The verdict is already written; a lost shadow row is a gap in the experiment, never a retry.
      captureError(error, { event: 'resolver.shadow_failed', claim_id: claim.id });
    }
  }
  await checkBudget(db, claim);
  return outcome;
}

async function applyDecision(
  deps: ResolverDeps,
  claim: ClaimRow,
  contract: ReturnType<typeof ContractSchema.parse>,
  window: { lockAt: Date; deadlineAt: Date },
  decision: Decision,
  thisRun: Map<string, GatheredItem>,
  now: Date,
): Promise<ClaimRunOutcome> {
  const { db } = deps;
  const base = { claimId: claim.id };

  if (decision.kind === 'wait') {
    const runs = await db
      .selectDistinct({ runAt: evidences.runAt })
      .from(evidences)
      .where(eq(evidences.claimId, claim.id));
    const days = Math.min(8, 2 ** Math.max(0, runs.length - 1)); // 1, 2, 4, 8 days
    await db
      .update(claims)
      .set({ nextCheckAt: new Date(now.getTime() + days * DAY_MS) })
      .where(eq(claims.id, claim.id));
    log('info', 'claim waits', {
      event: 'resolution.wait',
      claim_id: claim.id,
      slug: claim.slug,
      reason: decision.reason,
      next_in_days: days,
    });
    return 'waiting';
  }

  // A VOID is never published unread: a person checks it first (owner 2026-12-03; #2remg went out VOID
  // while the figure sat in the report's PDF). review:list shows it, resolve:manual decides it.
  if (decision.kind === 'final' && decision.outcome === 'void') {
    await flagForHuman(
      db,
      claim,
      { ...base, arbiterNotes: `void proposed: ${decision.voidReason}` },
      'void_review',
    );
    return 'needs_human';
  }

  if (decision.kind === 'final') {
    // An admissible absence disagreed with the records that decided it (004 FR-008): the records stand and
    // we are told, because this is the case that would make escalating worth building.
    if ('absenceDisagreed' in decision && decision.absenceDisagreed) {
      alert('resolution.absence_disagreed', {
        slug: claim.slug,
        outcome: decision.outcome,
      });
    }
    await finalize(db, claim, {
      ...base,
      outcome: decision.outcome,
      decidedBy: 'evidence',
      reviewStatus: 'final',
      decidedAt: now,
      decidingEvidenceId: decision.decidingEvidenceId,
    });
    return 'final';
  }

  if (decision.kind === 'needs_arbiter') {
    const candidates = decision.candidateIds.map((id) => ({
      id,
      item: thisRun.get(id)!,
    }));
    let answer;
    try {
      const arbitrated = await arbitrate(
        deps.llm,
        deps.arbiterModel,
        contract,
        window,
        candidates.map(({ item }) => ({
          sourceName: item.sourceName,
          trustLevel: item.draft.trustLevel,
          says: item.draft.says,
          eventDate: item.draft.eventDate,
          url: item.draft.url ?? '',
          sha256: item.contentSha256 ?? '',
          text: item.pageText,
        })),
      );
      answer = arbitrated.answer;
      await recordCosts(db, withClaim(arbitrated.costs, claim.id));
    } catch (error) {
      // Arbiter down: an outage, retried with backoff. Arbiter answer unusable: a human decides, so a
      // broken arbiter never re-runs the paid pipeline every hour.
      if (error instanceof LlmUnavailable)
        return waitAfterOutage(db, claim, [], now, error);
      if (!(error instanceof LlmSchemaError)) throw error;
      await recordCosts(db, withClaim(error.costs, claim.id));
      await flagForHuman(
        db,
        claim,
        {
          ...base,
          arbiterModelId: deps.arbiterModel,
          arbiterNotes: 'arbiter answer unusable',
        },
        'arbiter_malformed',
      );
      return 'needs_human';
    }
    if (
      answer.decision === 'decided' &&
      answer.deciding_index !== null &&
      answer.outcome
    ) {
      await finalize(db, claim, {
        ...base,
        outcome: answer.outcome,
        decidedBy: 'arbiter',
        reviewStatus: 'final',
        decidedAt: now,
        decidingEvidenceId: candidates[answer.deciding_index]!.id,
        arbiterModelId: deps.arbiterModel,
        arbiterNotes: answer.notes,
      });
      return 'final';
    }
    await flagForHuman(
      db,
      claim,
      { ...base, arbiterModelId: deps.arbiterModel, arbiterNotes: answer.notes },
      'arbiter_cannot_decide',
    );
    return 'needs_human';
  }

  await flagForHuman(db, claim, base, decision.reason);
  return 'needs_human';
}

// Outage: no evidence, no verdict; look again soon, backing off as the claim ages (1 h … 24 h). Still
// failing 30 days after the deadline: a human looks, instead of paid retries forever.
async function waitAfterOutage(
  db: Db,
  claim: ClaimRow,
  costs: CallCost[],
  now: Date,
  error: unknown,
): Promise<'outage' | 'needs_human'> {
  if (now.getTime() - claim.deadlineAt!.getTime() > OUTAGE_LIMIT_MS) {
    await recordCosts(db, withClaim(costs, claim.id));
    await flagForHuman(
      db,
      claim,
      {
        claimId: claim.id,
        arbiterNotes: 'sources unreadable for 30 days after the deadline',
      },
      'outage_too_long',
    );
    return 'needs_human';
  }
  const wait = Math.min(
    DAY_MS,
    Math.max(HOUR_MS, now.getTime() - claim.deadlineAt!.getTime()),
  );
  await db.transaction(async (tx) => {
    await tx
      .update(claims)
      .set({ nextCheckAt: new Date(now.getTime() + wait) })
      .where(eq(claims.id, claim.id));
    await recordCosts(tx, withClaim(costs, claim.id));
  });
  log('warn', 'source unavailable; claim waits', {
    event: 'resolver.outage',
    claim_id: claim.id,
    slug: claim.slug,
    error: String(error),
  });
  return 'outage';
}

async function finalize(
  db: Db,
  claim: ClaimRow,
  row: typeof resolutions.$inferInsert,
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.insert(resolutions).values(row);
    await tx
      .update(claims)
      .set({
        status: row.outcome === 'void' ? 'void' : 'resolved',
        nextCheckAt: null,
      })
      .where(eq(claims.id, claim.id));
    await recordEvent(
      tx,
      claim.id,
      'claim.judged',
      {
        slug: claim.slug,
        authorXUserId: claim.authorXUserId,
        outcome: row.outcome!,
        decidedBy: row.decidedBy!,
        ...(row.voidReason ? { voidReason: row.voidReason } : {}),
      },
      row.decidedAt ?? new Date(),
    );
    if (row.outcome === 'hit' || row.outcome === 'miss')
      await recordSourceStanding(
        tx,
        claim.id,
        row.outcome,
        row.decidedAt ?? new Date(),
      );
  });
  log('info', 'claim resolved', {
    event: 'resolution.decided',
    claim_id: claim.id,
    slug: claim.slug,
    outcome: row.outcome,
    decided_by: row.decidedBy,
    void_reason: row.voidReason,
  });
}

// The claim stays `resolving`; its resolution row keeps it out of later runs until a human decides.
async function flagForHuman(
  db: Db,
  claim: ClaimRow,
  row: Omit<typeof resolutions.$inferInsert, 'reviewStatus'>,
  reason: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.insert(resolutions).values({ ...row, reviewStatus: 'needs_human' });
    await tx
      .update(claims)
      .set({ nextCheckAt: null })
      .where(eq(claims.id, claim.id));
  });
  alert('resolution.needs_human', { claim_id: claim.id, slug: claim.slug, reason });
}

export function isOutage(error: unknown): boolean {
  return (
    error instanceof FeedUnavailable ||
    error instanceof SourceUnavailable ||
    error instanceof LlmUnavailable ||
    error instanceof LlmSchemaError
  );
}

const isWebContract = (contract: Contract) =>
  contract.resolution_method === 'model' && !contract.followers;

const withClaim = (costs: CallCost[], claimId: string) =>
  costs.map((cost) => ({ ...cost, claimId }));
