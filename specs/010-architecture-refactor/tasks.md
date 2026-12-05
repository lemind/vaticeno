# Tasks: One authoritative place per rule

**Spec**: `spec.md` · **Plan**: `plan.md` · Task IDs `T1001`–`T1099` (spec 010). Tests are requested by
FR-1010: each class gets a test that asserts the rule across all of its paths. These tests are written
first and fail against the current code.

Format: `- [ ] T#### [P?] [US#?] what, where`. [P] = different files, no open dependency.

## Phase 1: Setup

- [x] T1001 Record the baseline (typecheck, unit, integration, pytest, ruff, format) in `specs/010-architecture-refactor/verification.md`

## Phase 2: Foundational — migration (blocks US2, US3)

- [x] T1002 Write `drizzle/0031_published_verdicts.sql`: the `published_verdicts` view (security_invoker), grants and policies for `status_ro`/`settle_rw` on the view and `corrections`, `resolutions_void_needs_human_check` NOT VALID, `claims.verdict_withheld`; a `-- Down:` block; register it in `drizzle/meta/_journal.json`
- [x] T1003 Mirror it in `src/db/schema.ts`: `publishedVerdicts` via `pgView(...).existing()`, the check on `resolutions`, the column on `claims`; apply locally with `npm run db:migrate`

## Phase 3: US1 — the bot reads a fix and an edit as it read the original (P1)

**Independent test**: one X-shaped post (reply prefix, `@vaticeno`, a typed handle, a t.co link) gives the model the same text on all six paths.

- [x] T1004 [US1] Failing test `tests/integration/post-reading.test.ts`: new claim, "this" under own post, edited mention, fix under the answer, edit at lock, `claim:recheck`'s amend; assert the normalizer input on each
- [x] T1005 [US1] `src/lifecycle/post-text.ts`: `readPost()` and the branded `PostReading` (contracts/internal.md); move `cleanBody`/`forModel` and their HACK tag out of `src/bot/mentions.ts`
- [x] T1006 [US1] `src/lifecycle/claims.ts`: `evaluateClaimText`, `SubmitInput`, `AmendInput` take `post: PostReading`; help check, `worthMoreContext` and the needs-info reply read `forModel`, the follower check reads `posted`
- [x] T1007 [US1] `src/bot/mentions.ts`: one reading per mention and per post read; the fix path passes the mention's reading
- [x] T1008 [US1] `src/lifecycle/lock.ts` reads an edit through `readPost`; `src/web/server.ts` passes `botHandle` into the scheduler deps
- [x] T1009 [P] [US1] `src/cli/claim-recheck.ts`, `src/cli/claim-submit.ts`, `src/cli/claim-reply.ts` build readings with `readPost`
- [x] T1010 [US1] Update direct callers in `tests/integration/{submit,needs-info,lifecycle,no-content}.test.ts`; T1004 passes, the full suite stays green

## Phase 4: US2 — every surface tells the same verdict, and money follows it (P1)

**Independent test**: a corrected claim reads the same on every surface; a correction after confirmation is not paid out; the database refuses a machine VOID.

- [x] T1011 [US2] Failing test `tests/integration/published-verdict.test.ts`: corrected HIT→MISS seen as MISS by the claim, author, wager and home pages, `weekCounts`, and `confirmStakedVerdicts`; a final machine VOID insert is refused, a human one accepted, an old row untouched
- [x] T1012 [P] [US2] Failing test `settle/tests/`: a pending row whose verdict was corrected after confirmation is refused as a mismatch, and nothing is sent
- [x] T1013 [US2] `src/web/claim-page.ts`, `src/web/author-page.ts`, `src/web/wager-page.ts`, `src/web/home-page.ts` read `publishedVerdicts`
- [x] T1014 [US2] `src/content/record-run.ts` `weekCounts` and `src/resolve/settlement.ts` `confirmStakedVerdicts` read `publishedVerdicts`
- [x] T1015 [P] [US2] `settle/worker.py` `settle_confirmed` and `status/queries.py` verdict counts read `published_verdicts`
- [x] T1016 [US2] T1011 and T1012 pass; status tests stay green

## Phase 5: US3 — a reply goes out only when every rule allows it (P2)

**Independent test**: after STOP, no notice path posts and the audit reports nothing owed.

- [x] T1017 [US3] Failing test `tests/integration/reply-gate.test.ts`: after STOP, lock notice, verdict, correction and the hand recheck post nothing; the audit after the verdict job reports nothing owed; a reply that never left is `notSent`, any other failure `uncertain`; a posted reply joins the thread
- [x] T1018 [US3] `src/bot/reply.ts`: `postInThread()` (contracts/internal.md)
- [x] T1019 [US3] `src/bot/mentions.ts`: `sendReply` and quote retries post through the gate (`answer`); `rememberThread` removed
- [x] T1020 [US3] `src/bot/verdicts.ts`: verdicts, lock notices and corrections post through the gate (`notice`); STOP sets `verdict_withheld = 'stopped'`
- [x] T1021 [US3] `src/lifecycle/reconcile.ts` ignores withheld verdicts; `src/cli/claim-recheck.ts --post` posts through the gate
- [x] T1022 [US3] T1017 passes; `tests/integration/{bot,verdicts,reconcile}.test.ts` stay green

## Phase 6: US4 — one token refresh at a time (P3)

**Independent test**: two concurrent requests with an expired token make one refresh call.

- [x] T1023 [US4] Failing test `src/x/oauth.test.ts`: two concurrent `getValidAccessToken` calls with an expired stored token and an in-memory lock → one token-endpoint call, the same access token for both; a valid token takes no lock
- [x] T1024 [US4] `src/x/oauth.ts` `lock` option with the re-read; `src/jobs/lock.ts` `withBlockingLock`; `src/bot/wire.ts` `accessToken()` passes it

## Phase 7: Polish and verification

- [x] T1025 Full verification (quickstart.md), results with commands in `specs/010-architecture-refactor/verification.md`
- [x] T1026 [P] `docs/architecture/current.md`: describe the resulting code (risks closed, remaining ones named); ADRs 012–014 status "implemented, awaiting the owner's review"
- [x] T1027 [P] README (layout and the verdict line), CHANGELOG entry and `package.json` version 1.17.2

## Dependencies

Phase 1 → Phase 2 → {US1, US2, US3} → US4 → Phase 7. US1 needs no migration and could start before Phase 2.
US2 and US3 both need T1002–T1003. US3 also touches `bot/mentions.ts` after US1, so it runs after US1.
Parallel: T1009 with T1008; T1012 and T1015 (Python) beside the Node tasks of US2; T1026 with T1027.

## Strategy

MVP: US1 + US2, the two P1 classes; US2 is the money. Each phase ends with the full suite green, so the
branch can ship after any phase.
