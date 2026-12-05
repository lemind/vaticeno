# Plan: One authoritative place per rule

**Spec**: `specs/010-architecture-refactor/spec.md` · **Branch**: `010-architecture-refactor` ·
**Architecture**: `docs/architecture/{current,assessment,target}.md` · **ADRs**: 012, 013, 014

## Technical Context

Node 22 + TypeScript (strict), Drizzle on Postgres 16 (Supabase in production), Python 3.12 settlement
worker and status page (psycopg). Tests: `node --test` for unit and integration (real Postgres in Docker),
pytest for Python. **No new dependency, process or service.** Nothing unknown remains: the decisions are in
[research.md](research.md).

## Constitution Check (before and after design: pass)

| Principle | Effect of this plan |
|---|---|
| I. Lock immutable | untouched; the frozen-contract trigger is unchanged |
| II. Checkable by construction | strengthened: the VOID-needs-a-person rule moves to the database (FR-1005) |
| III. Outage is not a verdict | untouched. The reply gate keeps "never sent" (may retry) apart from "may have landed" (never retried) |
| IV. Speak only when spoken to | strengthened: STOP is applied to every notice path, including the hand recheck (FR-1007). Caps unchanged. The "guarded lease" bullet is still unbuilt, as CLAUDE.md records; this plan does not change that |
| V. IDs, not text | `PostReading` lives in memory only; no new column holds text. `verdict_withheld` holds a reason code |
| VI. Platform policy | untouched |
| VII. Boring by design | no dependency. Each shared piece has at least three real users: post reading 6, reply gate 6, view 8 |

## Design

### 1. One post reading (FR-1001–1003, ADR 012)

- **New** `src/lifecycle/post-text.ts`, pure: `readPost(raw, typedFrom, botHandle): PostReading`, with
  `{ body, forModel, posted }`. `body` is today's `cleanBody` (every handle off; routing and commands).
  `forModel` is today's `forModel` (from `typedFrom`, our handle off, t.co links off, typed handles kept).
  `posted` is `raw`. `PostReading` carries a `unique symbol` brand that only `readPost` sets. The HACK tag
  for the t.co strip moves with the code.
- `src/lifecycle/claims.ts`: `evaluateClaimText(deps, post: PostReading, now, costs, context, authorId,
  fixing)`. `SubmitInput` and `AmendInput` take `post: PostReading` in place of `text` and `posted`. The
  help check, `worthMoreContext` and the needs-info reply read `post.forModel`. The follower check reads
  `post.posted` (unchanged, FR-1003).
- `src/bot/mentions.ts`: builds the reading once per mention, via `readPost(mention.text,
  display_text_range?.[0], botHandle)`, and once per post read (parent, edited version). The fix path passes
  the mention's reading; the amend's `text: body` goes away. `cleanBody` and `forModel` are deleted here.
- `src/lifecycle/lock.ts`: `readPost(post.text, post.typedFrom, deps.botHandle ?? 'vaticeno')`.
  `src/web/server.ts` passes `botHandle: config.X_BOT_HANDLE` into the scheduler deps, so lock no longer
  falls back silently.
- `src/cli/claim-recheck.ts`, `claim-submit.ts`, `claim-reply.ts`, `seeds.ts`, `corpus.ts`: same rule
  (Stage 0 text has no prefix: `typedFrom` 0).

### 2. Published verdict (FR-1004–1006, ADR 013)

- **Migration** `drizzle/0031_published_verdicts.sql`, registered in `meta/_journal.json`, `-- Down:` block:
  - `CREATE VIEW published_verdicts WITH (security_invoker = true)`: `claim_id, outcome, decided_outcome,
    corrected, decided_by, decided_at, void_reason, deciding_evidence_id, resolution_id`, from `resolutions`
    left-joined to `corrections`, where `review_status = 'final'`.
  - GRANT SELECT on the view to `status_ro` and `settle_rw`. GRANT SELECT on `corrections` to both, with
    select policies (RLS is on for `corrections`).
  - `ALTER TABLE resolutions ADD CONSTRAINT resolutions_void_needs_human_check CHECK (review_status <> 'final'
    OR outcome IS DISTINCT FROM 'void' OR decided_by = 'human') NOT VALID`.
  - `ALTER TABLE claims ADD COLUMN verdict_withheld text CHECK (verdict_withheld IN ('stopped'))` (§3).
- `src/db/schema.ts`: `publishedVerdicts = pgView(...).existing()`. The constraint and the column are added
  to the table definitions, so the schema and the database say the same thing.
- **Readers moved to the view**: `web/claim-page.ts`, `web/author-page.ts`, `web/wager-page.ts`,
  `web/home-page.ts`, `content/record-run.ts` (`weekCounts`), `resolve/settlement.ts`
  (`confirmStakedVerdicts`: the outbox outcome is the published one), `status/queries.py` (verdict counts),
  `settle/worker.py` (`settle_confirmed` compares with the view's `outcome`).
- Readers that stay on `resolutions` on purpose: the resolver and `resolve:manual` (they write it),
  `recheck.ts` (it re-decides the *decided* verdict and writes corrections), the verdict reply (it announces
  the decided verdict; its correction follows separately) and `reconcile.ts`.

### 3. One reply gate (FR-1007–1008, ADR 014)

- **New** `src/bot/reply.ts`: `postInThread(deps, { inReplyTo, text, authorId, kind: 'answer' | 'notice',
  slug?, thread? })` → `{ posted: string } | { suppressed: 'allowlist' | 'stopped' } | { notSent: true } |
  { uncertain: true }`. It reports a failure through `captureError` and alerts `reply.not_sent`, as today,
  and adds `[reply id, ...thread]` to `thread_tweet_ids` as a set.
- Callers: `bot/mentions.ts` `sendReply` (kind `answer`; the file mark and caps stay; `onNotSent` and
  `withholdLock` stay with the caller; `rememberThread` goes away), quote retries (`answer`),
  `bot/verdicts.ts` `deliverVerdicts` and `postLockReplies` and `postCorrection` (`notice`),
  `cli/claim-recheck.ts` (`notice`).
- `deliverVerdicts`: a STOP author's verdict is marked with `verdict_withheld = 'stopped'` in the same update
  as `verdict_reply_at`. `lifecycle/reconcile.ts` ignores rows where `verdict_withheld` is not null.
- A mention reply's allowlist check stays where it is (before routing: nothing is recorded for an author
  outside it). The gate's check is then a no-op, kept so that every path has it.

### 4. Token refresh lock (FR-1009, ADR 014)

- `src/x/oauth.ts` `getValidAccessToken(creds, opts?: { forceRefresh?, lock? })`. A valid, unforced token
  returns without the lock. Otherwise: take the lock, read the file again, and if the stored access token
  differs from the one seen before locking, return it; else refresh, save, return.
- `src/bot/wire.ts` `accessToken()` passes `lock: (fn) => withBlockingLock(getLockSql(), 'x-oauth-refresh',
  fn)`. `src/jobs/lock.ts` gains `withBlockingLock` (`pg_advisory_lock` on a reserved connection, released
  in `finally`). A lock failure throws, which `accessToken` already turns into `PostNotSent`.

## Phases (each one leaves the suite green and deployable)

1. **Failing tests first** for the confirmed defects: fix path and lock edit (class A), correction after
   confirmation (D, Node and Python), STOP via the hand recheck, and the audit false alarm (E).
2. **Post reading** (§1). The class-A tests pass.
3. **Migration + published verdict** (§2). The class-D tests pass, the constraint test passes, and the
   Python worker test passes.
4. **Reply gate + withheld verdicts** (§3). The class-E tests pass.
5. **Token lock** (§4), with its unit test.
6. **Verification and docs**: the full suite, `current.md` updated to the resulting code, README and
   CHANGELOG entry, version bump (a fix: patch, `1.17.2`), tasks marked.

## Rollout and rollback

Apply `0031` on production (`npx tsx --env-file=.env.production src/cli/db-migrate.ts`), then deploy. The
migration is additive and its `-- Down:` block reverses it. The code tolerates the migration being present
before the deploy. It needs the migration once deployed, as every earlier one has.

## Complexity Tracking

None: no constitution violation.
