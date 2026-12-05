# Architecture assessment and recurring-bug analysis (2026-12-05)

Companion to [current.md](current.md). Evidence is the source at `cdcc939` and its git history (157 `fix`
commits). **Confirmed** means shown by reading the code path end to end, and by a failing test where one
exists now (spec 010, Phase 1). **Hypothesis** means the code allows it but no incident or test has shown it.

Baseline on the same commit: `tsc --noEmit` clean, 225 unit tests, 263 integration tests (local Postgres),
52 Python tests, ruff clean. Every one passes. The green suite and the returning bugs are two sides of the
same finding: the tests check each path in isolation, so a rule kept separately on each path can drift
without any test failing.

## Part 1 — Recurring bug classes

Fix commits per file: `bot/mentions.ts` 45, `lifecycle/claims.ts` 22, `replies/templates.ts` 18,
`resolve/resolver.ts` 12, `bot/verdicts.ts` 12, `contract/x-profile.ts` 11.

### A. "The model read the wrong text" — Confirmed, still open

**History.** T428 (`ff993d1`, `79bfc50`: t.co links made a prediction read as news), T029 (`223a002`: the
fix path passes the thread too), `948067b` (a fix tells the model it completes the author's own claim),
T110/T111 (`6d2cc84`, `b795cda`: edited mentions), T439 (`e188ba8`, `28743f1`, today: the model reads the
handles the author typed, not ours or X's reply prefix).

1. **What failed.** The normalizer judged text different from what the author wrote: links left in, the
   author's handles stripped, X's reply prefix left in.
2. **Responsible component.** No single one. Five call sites each build the model's text:
   | Path | Code | Text given to the model |
   |---|---|---|
   | new claim in the mention | `mentions.ts:294` | `forModel(text, bot, display_text_range[0])` |
   | `@vaticeno this` under own post | `mentions.ts:265` | `forModel(post.text, bot, typedFrom)` |
   | edited mention | `mentions.ts:356` | `forModel(post.text, bot, typedFrom)` |
   | **fix under the bot's answer** | `mentions.ts:193` → `claims.ts:395` | `cleanBody(text)`: **every handle stripped**, links kept |
   | **edit found at lock** | `lock.ts:154` | **raw** `post.text`: prefix, `@vaticeno`, t.co links |
   | **`claim:recheck`** | `cli/claim-recheck.ts:33` | **raw** `post.text` |
3. **Why the architecture allowed it.** `evaluateClaimText(deps, text, now, costs, context, authorId,
   posted, fixing)` takes two strings by position, and "text" means something different at each caller.
   No type says "this text has been prepared for the model".
4. **Why the tests missed it.** Each fix added a scenario for the path where the bug showed. The T439
   test covers only the new-mention path. The lock-edit tests (`lifecycle.test.ts:85-130`) feed stubs like
   `'BTC closes above 160k by end of 2026'`, never a post shaped as X delivers it (prefix, `@vaticeno`,
   t.co links).
5. **Was the fix local?** Yes, each time. T428 and T439 were each applied to three of the five paths.
6. **Structural correction.** One function turns a post as X delivers it into what the model reads, and the
   normalizer's entry point accepts only its result (ADR 012).

### B. "Whose follower count" — partly structural

**History.** T419 (`a418cb9`, `20237fb`), T430 (`fbe2451`, `cace9d0`), T431 (`24d402c`), T432 (`8d83e50`,
`366b7c3`), T435 (`70fd6cf`, `e6bafa5`, `66c641f`), T439.

The account is decided in four places from three texts: the model (from the model text plus the poster's
handle), `followerAccount()` (from the raw post, X's reply prefix included), `profileHandle()` (from the
URL the model wrote), and `followerReadFromProfile()` again at resolve time. Most of these fixes are
product heuristics (negation words, first person) and belong where they are. The structural part is class
A: two components reading two different texts. ADR 012 carries both texts in one value, so they come from
the same post. Which of the two the account should be read from is left to the owner (open question 1 in
the spec): changing it would change which account some claims are about.

### C. "Whom the bot answers" — mostly rule churn, now in one function

**History.** `3cde55c`, `391e6d0`, `c60eee9`, `b9ba64d`, `86a9f9e`, `58f0642`, `7ede175`, `19944ed`,
`43ad584`, `cc2c34e`, `a26cdb8`, `891f826`.

The owner's rule changed six times between 2026-10-09 and 2026-12-04. Since `891f826` it lives in one
function (`taggedUs`, `mentions.ts:118`), and Grok is handled in one place. **Not an architecture defect**;
nothing structural is proposed. What remains is class A: routing, the tag check and the model each read a
different slice of the same post, and ADR 012 gives them one.

### D. "A verdict published wrongly, or not as corrected" — Confirmed, still open

**History.** `3ab6b24` (a correction never posted twice), `f655720`, `7c6174b`, `cf1ced7` (the page shows
the corrected verdict), `985150e` + `1a12a2b` (a VOID waits for a person; the second commit was needed
because the first enforced it in the resolver only).

1. **What failed.** Different surfaces told different verdicts for the same claim.
2. **Responsible component.** Every reader of `resolutions`.
3. **Why it was allowed.** The published verdict is a rule ("final; a correction replaces it; a VOID only
   if a person decided it"), but nothing in the code or the database states it once. Each reader writes
   its own query:
   | Reader | Applies the correction | Applies the VOID rule |
   |---|---|---|
   | X verdict reply (`bot/verdicts.ts:50`) | — (the correction posts separately) | yes |
   | claim, author, wager pages | yes | no |
   | home page counts, Friday record, status page | no | no |
   | **settlement** (`resolve/settlement.ts:40`, `settle/worker.py:161`) | **no** | no |
4. **Why the tests missed it.** Each surface is tested against its own expectation; no test asks two
   surfaces about the same claim.
5. **Was the fix local?** Yes. `1a12a2b` exists because `985150e` was.
6. **Remaining defects.** **Confirmed:** a correction written after a stake verdict was confirmed
   (`state = 'pending'`) does not stop the worker. It compares the row with `resolutions.outcome`, which a
   correction never changes, and pays out the replaced outcome. **Confirmed:** the Friday record and the
   home page count uncorrected outcomes. **Confirmed:** nothing in the database stops a final VOID with no
   person behind it.
7. **Structural correction.** One database view states the published verdict, every reader uses it, and a
   constraint enforces the VOID rule where the row is written (ADR 013).

### E. "A reply that was or wasn't sent" — Confirmed, still open

**History.** `9fae760`, `65f2a42`, `8999a52`, `47fc659`, `b795cda` (lock replies capped and joining the
thread), `3716e89` (remember every thread), `400ee25`/`fffcba7`/`cfcf00f` (STOP), `49cdd7a` (verdict repost
skips STOP), and the 2026-10-07 incident (`verdict.not_sent`).

1. **What failed.** One outbound path forgot one of the reply gates.
2. **Responsible component.** Six paths post a reply: mention replies, quote retries, lock replies,
   verdicts, corrections and `claim:recheck --post`. Each one implements STOP, the allowlist, caps,
   "may have landed" vs "never sent", and the thread record itself:
   | Path | STOP | Allowlist | Cap | Mark before post | Joins thread |
   |---|---|---|---|---|---|
   | mention reply | file + table | yes | file log, 300/day | file | when a claim is named |
   | lock reply | table | yes | per run only | none | yes |
   | verdict | table | yes | 100/day (own count) | column | yes |
   | correction | table | yes | none | column | yes |
   | **`claim:recheck --post`** | **no** | **no** | **no** | **no** | **no** |
3. **Why it was allowed.** No shared gate: the rules live in the caller.
4. **Why the tests missed it.** The STOP test for verdicts and the reconcile test sit in different files.
   **Confirmed defect:** `deliverVerdicts` marks a STOP author's verdict as replied with no reply id
   (`verdicts.ts:92-104`), which is exactly what `auditOwedWork` alerts on (`reconcile.ts:31-38`). Every
   such verdict raises `reconcile.verdicts_owed` every two hours, forever.
5. **Was the fix local?** Yes, each time.
6. **Structural correction.** One gate for every reply the bot posts (ADR 014). The verdict ledger records
   why nothing was posted, so the audit can tell a STOP from a reply that may have landed.

### F. "Spend not recorded" — stable

`043c0c2`, `09e8d91`, `2ba2f05`, `711d2e6`, `6fc2896`. Costs are recorded at each call site, with four
helpers of differing failure behaviour. The last fix was 2026-11-30 and the pattern has settled. **Not
changed** by this refactor: recorded as Medium below.

### G. "Settlement worker stopped by one claim" — fixed for good

`97ba856`, `449faeb`, `14a3b43`. Per-claim isolation is in place and tested. No action.

### C1. A correction after the verdict is on the chain — Confirmed; closed by spec 011 (found in review, 2026-12-05)

**Closed** (ADR 015): corrections for claims with stakes in their hold are looked for hourly, and the referee voids
every affected stake while the hold lasts. Left open on purpose: a void not mined before the hold ends can lose to a
permissionless `payout()`.

Spec 010 stops a corrected verdict only while its outbox row is `pending`. After the worker sends `settle()`,
the stake is `Settled`, the 72-hour hold runs, and `payout()` (`contracts/src/EscrowV2.sol`) pays the on-chain
outcome to anyone who calls it after the hold, including the worker's own `finish_stakes` (`settle/worker.py`),
which never compares the stake with the published verdict. `voidStake()` (oracle or guardian, inside the hold) is
the only stop. No code sends it, and no alert tells the guardian that a staked verdict was corrected, although
the settlement policy relies on such an alert. After the hold, nothing on chain can change the payout. Spec 011 (ADR 015) closes it as far as the contract allows; its consistency review also found that the
weekly recheck mostly runs after a hold has ended, and that a partly settled claim can hide `Settled` stakes under a
`pending` or `failed` row.

### H. Shared rotating token — Hypothesis

The service, each feed-timer process and the CLIs refresh the same rotating OAuth 2.0 token with no lock
(`x/oauth.ts:139-156`). Two refreshes from one stored refresh token leave one of them holding a spent token.
If X revokes the token family on reuse, as OAuth 2.1 recommends, the account stops posting until someone
logs in again. No incident has been traced to this. The memory of "root rewrites the token file and the bot
stops posting" is a different cause: file ownership. The fix is cheap (ADR 014).

## Part 2 — Structured assessment

| # | Finding | Severity | Evidence | Why it matters | Correction |
|---|---|---|---|---|---|
| 1 | A correction does not reach settlement | **High** | `settlement.ts:40`, `worker.py:153-165` | money can follow a verdict the bot has publicly withdrawn | published verdict view; the worker reads it (ADR 013) |
| 2 | Model text prepared five ways | **High** | class A table | the most-fixed area keeps regressing; two paths are wrong today | `readPost()` + typed input (ADR 012) |
| 3 | Published verdict defined in ~10 queries | **High** | class D table | surfaces disagree; every new surface adds a variant | view + constraint (ADR 013) |
| 4 | Reply gates re-implemented per path | **High** | class E table | `claim:recheck` ignores STOP; false "owed" alerts forever | one reply gate (ADR 014) |
| 5 | VOID-only-if-human enforced in code only | Medium | `resolver.ts:392`, `verdicts.ts:54` | any new writer bypasses it | `NOT VALID` check constraint (ADR 013) |
| 6 | Unlocked refresh of a shared rotating token | Medium (hypothesis) | `oauth.ts:139` | the account can be logged out | advisory lock around refresh (ADR 014) |
| 7 | Mention ledger in a file | Medium | `ingest/state.ts:5` | not transactional with claims; not backed up | **deferred**: no defect traced to it; moving it would touch the live intake. Named in the target as the next step. |
| 8 | Cost recording helpers with different failure semantics | Medium | `mentions.ts:695`, `claims.ts:196`, `mentions.ts:1235` | lost spend rows are invisible | deferred: stable since 2026-11-30 |
| 9 | `routeMention` mixes decision and effects | Medium | `mentions.ts:137-347` | hard to test as a decision table | reduced by #2 and #4; a full split is not justified yet (KISS) |
| 10 | `contract/x-profile.ts` does I/O in the core | Low | imports `resolve/fetch`, X lookups | layering only | none |
| 11 | Directory cycles `llm`↔`resolve`, `contract`↔`resolve` | Low | `judges.ts:6`, `x-profile.ts:4` | none observed | none |

**By dimension.**
- **Separation of concerns, cohesion.** Good in `resolve/` (gates, decide and trust are pure and tested
  exhaustively) and `content/`. Weak in `bot/mentions.ts`.
- **Single source of truth.** Strong for the claim lifecycle (triggers). Weak for "the published verdict"
  (#3), "the text the model reads" (#2), "a reply may be posted" (#4) and the mention ledger (#7).
- **Data consistency and transactions.** Claim writes, evidence and resolution writes are each one
  transaction. Mark-before-post is applied consistently where it exists.
- **Concurrency and idempotency.** Jobs run under advisory locks; claims are unique per source post; feed
  slots are unique in the database. The shared token (#6) is the one unguarded cross-process write.
- **Error propagation.** "Outage is not a verdict" is applied uniformly via `isOutage()`. `PostNotSent`
  versus "may have landed" is applied on four of the six reply paths (#4).
- **Security boundaries.** Narrow database roles for the worker and the status page, with column grants.
  SSRF guard on fetches (spec 009). No change needed.
- **Testability and observability.** Integration tests against real Postgres; every job writes
  `job_state`; alerts are wired. The gap is cross-path invariant tests (Part 1, A4, D4, E4).
