# Target architecture (spec 010) — as built

**Status**: implemented on branch `010-architecture-refactor` (version 1.17.2). Verified as recorded in
`specs/010-architecture-refactor/verification.md`. The section "As built" at the end lists where the code differs
in detail from the first draft of this page.

The target keeps everything [current.md](current.md) shows working: the processes, the database as the
authority, the triggers, the outbox, the mark-before-post rule, the feed ledger and the narrow roles. It
changes one thing, applied in three places where the assessment found the cause of returning bugs: **a rule
that several paths depend on is stated once, at the boundary that owns it, and every path goes through
it.** It adds no service, framework or dependency.

## What changes

| Rule | Today | Target | Owner of the rule | ADR |
|---|---|---|---|---|
| The text the contract model reads | built at 5 call sites, 3 different ways | `readPost()` builds every view of a post once; the normalizer's entry point accepts only its result | `lifecycle/post-text.ts` (pure) | [012](../decisions/012-one-post-reading.md) |
| The published verdict of a claim | ~10 queries, 4 variants | `published_verdicts` view: final resolution, a correction replaces it; every reader, both runtimes | Postgres (`drizzle/0031`) | [013](../decisions/013-published-verdict.md) |
| A final VOID needs a person | resolver and verdict job, in code | plus a check constraint on `resolutions` (new rows) | Postgres | 013 |
| Money follows the published verdict (until it is on the chain) | worker compares with `resolutions.outcome` | Node confirms the published verdict; the worker compares with the view. After `settle()`: open, C1, spec 011 | Postgres view, read by both | 013 |
| A reply may be posted, and what happened to it | each of 6 paths | `postInThread()`: allowlist, STOP for notices, send, "never sent" vs "may have landed", thread record | `bot/reply.ts` | [014](../decisions/014-one-reply-gate.md) |
| Why a verdict went unposted | no record; audit cannot tell STOP from "may have landed" | `claims.verdict_withheld` names it; the audit skips withheld ones | Postgres | 014 |
| Refreshing the shared X token | each process, unlocked | under one Postgres advisory lock; the file is read again inside it | `x/oauth.ts` + `bot/wire.ts` | 014 |

## Target diagram

```mermaid
flowchart TB
  subgraph Intake["bot/ (X intake)"]
    route["routeMention<br/>decides what a post means"]
    reading["lifecycle/post-text.ts<br/>readPost(raw, typedFrom, bot)<br/>→ PostReading { body, forModel, posted }"]
  end
  subgraph Paths["Every path into the normalizer"]
    p1[new claim] & p2["'this' under own post"] & p3[edited mention] & p4[fix under the answer] & p5[edit at lock] & p6["claim:recheck"]
  end
  eval["lifecycle/claims.ts<br/>evaluateClaimText(deps, PostReading, …)"]
  p1 & p2 & p3 & p4 & p5 & p6 --> reading --> eval
  route --> p1 & p2 & p3 & p4

  subgraph Replies["Every reply the bot posts"]
    r1[mention answer] & r2[lock notice] & r3[verdict] & r4[correction] & r5["claim:recheck --post"]
  end
  gate["bot/reply.ts postInThread()<br/>allowlist · STOP (notices) · send ·<br/>NotSent vs uncertain · thread record"]
  r1 & r2 & r3 & r4 & r5 --> gate --> xapi[X API]
  token["x/oauth.ts refresh<br/>under advisory lock 'x-oauth-refresh'"]
  gate --> token

  subgraph PG["Postgres (authority)"]
    res[(resolutions)]
    cor[(corrections)]
    view{{"published_verdicts view<br/>security_invoker"}}
    con["check: final VOID ⇒ decided_by = human"]
    res --> view
    cor --> view
    con -.-> res
  end
  pages["claim · author · wager · home pages"] --> view
  record["Friday record"] --> view
  status["status page (Python)"] --> view
  confirm["settlement confirm (Node)"] --> view
  worker["settle worker (Python)"] --> view
```

## Boundaries, ownership and semantics

- **Processes**: unchanged. The service runs pages and claim jobs, the feed runs as timer processes, the
  worker as one process per market, and the status page on its own.
- **Dependency direction**: unchanged, with one addition: `bot/` → `lifecycle/post-text` (inward).
  `lifecycle/lock.ts` uses the same function, so nothing in `lifecycle/` imports `bot/`.
- **Data ownership**: unchanged writers. The view is read-only and owned by migrations. `settle_rw` and
  `status_ro` get SELECT on it and on `corrections`, the latter with a policy, as for every table they read.
- **Transactions**: unchanged. Settlement confirmation still moves a claim's rows in one `UPDATE … WHERE
  state = 'open'`.
- **State transitions**: the claim machine is unchanged. The outbox gains no state: a correction found
  after confirmation is refused by the worker as a mismatch, the existing safety path (`failed`; the
  stakes refund at the timeout), with an alert.
- **Retry and idempotency**: the gate classifies every failure as `not_sent` (provably never left; the
  caller may retry) or `uncertain` (never retried, INIT_SPEC §6.7). Callers keep their own durable mark,
  because their ledgers differ for real reasons: a file for mentions, columns for verdicts and corrections,
  rows for wagers and the feed.
- **Security**: the view runs as its caller (`security_invoker`), so row-level security still applies to
  each role.

## Considered and not chosen

- **One outbound-post table for every reply** (move the mention file, verdict columns and corrections
  columns into one ledger). It would remove the per-path ledgers too. Not chosen now: it rewrites the live
  intake and three working ledgers to fix defects the gate already fixes. It is the natural next step,
  together with the mention ledger moving into Postgres (assessment #7).
- **Splitting `routeMention` into a pure decision table plus effects.** Not chosen: with the post reading
  and the reply gate taken out, what remains is the product's routing, and it is tested scenario by
  scenario. A split before a third reason to do it would be an abstraction ahead of need (AGENTS.md).
- **A materialized table of published verdicts, kept by trigger.** A view is enough at this size and cannot
  drift.

## As built

- The reply gate also takes the caller's **mark**, the durable "about to post" record, and calls it after its
  checks and before the post. A STOP is therefore found before anything is marked, and a mark that finds the
  work already done returns `suppressed: 'already'`. The verdict job sets `verdict_reply_at` and
  `verdict_withheld` in one update.
- Alerts and errors from the gate are named by a `label`: `reply.*` (mentions, as before), `verdict.*` (as
  before), `lock.*` and `correction.*`. The last two were `lock.reply_failed` and `verdict.correction_failed`.
- The hand recheck (`claim:recheck`) became a service, `src/bot/recheck-claim.ts`, so the CLI is a thin entrypoint
  and the path can be tested.
- The token lock polls `pg_try_advisory_lock` with a 30-second deadline (`withBlockingLock`, `src/jobs/lock.ts`),
  so a hung holder fails a refresh as "never sent" instead of blocking every post.

## Migration and rollback

One migration, `0031_published_verdicts.sql`:
1. the view, with grants and policies;
2. `resolutions_void_needs_human_check … NOT VALID`, so rows written before 2026-12-03 (already published)
   stay as they are and every new row is checked;
3. the `claims.verdict_withheld` column.

All three are additive. Its `-- Down:` block drops each one. The code reading the view ships in the same
deploy: the migration is applied before the deploy (README "Deploy"), and the old code ignores the new
objects. The Python worker change ships in the same deploy. A worker still running the old code compares
with `resolutions` exactly as it does today, which is no worse.
