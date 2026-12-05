# Feature Specification: One authoritative place per rule

**Feature Branch**: `010-architecture-refactor` · **Created**: 2026-12-05 · **Status**: Draft

**Input**: Owner, 2026-12-05: bugs return in areas that were fixed before; tests pass and the problems come
back. Review the whole system, find the structural causes, design a target architecture, and implement it,
with regression tests for each class. No new features.

The review is in [current.md](../../docs/architecture/current.md) (how the system works today, five
diagrams), [assessment.md](../../docs/architecture/assessment.md) (recurring-bug root causes and the
structured assessment) and [target.md](../../docs/architecture/target.md) (the architecture this spec
builds, with its diagram). Decisions: ADR [012](../../docs/decisions/012-one-post-reading.md),
[013](../../docs/decisions/013-published-verdict.md), [014](../../docs/decisions/014-one-reply-gate.md).

## The problem in one paragraph

Three rules that many paths depend on have no single home. *What text the contract model reads* is built at
five call sites, three different ways. *Which verdict a claim has* is written as about ten separate queries
that disagree, and settlement ignores corrections. *Whether and how a reply may be posted* is re-implemented
by six reply paths, and one of them ignores STOP. Each past fix landed on the path where its bug was seen,
and the tests check each path alone, so the other paths drifted while every test stayed green.

## User Scenarios & Testing

### User Story 1 — The bot reads a fix and an edit the way it read the original (Priority: P1)

An author records a prediction, then fixes it under the bot's answer ("make it @bob's followers"), or edits
the post before it locks. The bot judges the fix or the edit on the words the author typed, exactly as it
judged the original: X's reply prefix, the bot's own handle and shortened links are left out, and handles
the author typed are kept.

**Why this priority**: this is the most-fixed area of the product (class A), and two paths are wrong today.

**Independent Test**: send the same post shape (reply prefix, `@vaticeno`, a typed handle, a t.co link)
through every path that reaches the model: new claim, "this" under one's own post, edited mention, fix
under the answer, edit found at lock, hand recheck. The model must receive the same prepared text on every
path.

**Acceptance Scenarios**:
1. **Given** an open claim, **When** its author replies `@vaticeno make it @bob reaching 1000 followers`,
   **Then** the model reads `make it @bob reaching 1000 followers`.
2. **Given** a recorded claim whose post is edited before lock to `@carol @vaticeno BTC above 160k by
   2026-12-31 https://t.co/x`, with `@carol` as X's reply prefix, **When** the lock job finds the edit,
   **Then** the model reads `BTC above 160k by 2026-12-31`.

### User Story 2 — Every surface tells the same verdict, and money follows it (Priority: P1)

A claim's verdict is corrected. Its page, its author's page, the home page counts, the weekly record, the
owner's status page and settlement all use the corrected verdict. A stake whose verdict is corrected after
settlement was confirmed, but before the verdict is written to the chain, is not settled on the withdrawn outcome.
A correction after the verdict is on the chain is not covered here: that is finding C1, handled by spec 011.

**Why this priority**: real money (class D). This is the only finding that can pay out on a verdict the
bot has publicly withdrawn.

**Independent Test**: one claim with a final verdict and a correction. Every surface and the settlement
worker are asked about it, and all of them must answer with the correction's outcome. A final VOID with no
person behind it is refused by the database.

**Acceptance Scenarios**:
1. **Given** a HIT corrected to MISS, **When** the home page, the weekly record and the status page count
   verdicts, **Then** the claim counts as a MISS.
2. **Given** a stake confirmed as HIT and waiting to settle, **When** a correction to MISS is written and
   the worker runs, **Then** nothing is paid out on HIT, the row is refused as a mismatch, and its stakes
   refund at the timeout.
3. **Given** any process, **When** it writes a final VOID that no person decided, **Then** the database
   refuses it.

### User Story 3 — A reply goes out only when every rule allows it, and the audit tells the truth (Priority: P2)

Every reply the bot posts passes through the same checks: the allowlist; STOP, for anything the author did
not just ask for; the difference between a post that provably never left and one that may have landed;
and the claim's thread record. A verdict withheld because its author sent STOP is recorded as withheld, so
the two-hourly audit never reports it as owed.

**Why this priority**: STOP is a promise to people (constitution IV), and a false alert every two hours
teaches the owner to ignore real ones.

**Independent Test**: an author sends STOP. Every notice path (lock notice, verdict, correction, hand
recheck) then posts nothing to them, and the audit reports nothing owed.

**Acceptance Scenarios**:
1. **Given** an author who sent STOP, **When** the owner runs the hand recheck with posting on, **Then**
   nothing is posted.
2. **Given** an author who sent STOP and a final verdict, **When** the verdict job and then the audit run,
   **Then** no reply is posted and no "verdict owed" alert is raised.

### User Story 4 — The X login survives two processes refreshing it at once (Priority: P3)

The bot and a feed job both find the X token expired at the same moment. Only one of them refreshes it, and
the other uses the new token.

**Why this priority**: a hypothesis (no traced incident), but a cheap guard on the one unguarded write
shared between processes.

**Independent Test**: two concurrent token requests with an expired stored token make exactly one refresh
call, and both receive the new access token.

### Edge Cases

- A mention that is not a reply has no prefix: the whole text is the author's.
- A reply X delivers without its prefix range: the whole text is read, as today, and a warning is logged.
- A correction to VOID: VOID is what every surface shows, and settlement treats it as any other mismatch.
- VOIDs published before 2026-12-03 without a person stay as they are. The database rule checks new and
  changed rows only.
- The database is down while the token is still valid: posting takes no lock and goes on. A refresh during
  the outage fails as "never sent", as today.

## Requirements

### Functional Requirements

- **FR-1001**: Every path that hands a post to the contract model (new claim, "this" under one's own post,
  edited mention, fix under the answer, edit found at lock, hand recheck) prepares the text through one
  shared rule. The rule removes X's reply prefix, the bot's own handle and shortened links, and keeps the
  handles the author typed.
- **FR-1002**: The model's entry point accepts only text prepared by that rule. A path that tries to pass
  anything else does not build.
- **FR-1003**: The account a follower-count claim is about is decided exactly as today (from the whole post
  as written). See Assumptions.
- **FR-1004**: A claim's published verdict is stated once: the final resolution, replaced by its
  correction when there is one. Every surface that shows, counts or pays on a verdict reads that statement:
  the claim, author, wager and home pages, the weekly record, the status page, settlement confirmation and
  the settlement worker.
- **FR-1005**: The database refuses any new or changed final VOID not decided by a person. Earlier rows are
  kept as they are.
- **FR-1006**: The settlement worker writes to the chain only the published verdict. A row whose outcome no
  longer matches it is refused through the existing mismatch path, with its reason logged. (Once a verdict is on
  the chain, a later correction is spec 011's.)
- **FR-1007**: Every reply the bot posts (mention answer, quote retry, lock notice, verdict, correction,
  hand recheck) goes through one gate. The gate applies the allowlist, applies STOP to notices, posts,
  classifies a failure as "never sent" or "may have landed", and adds the reply to the claim's thread.
- **FR-1008**: A verdict deliberately not posted (author sent STOP) is recorded as withheld, with its reason.
  The owed-work audit reports only verdicts that may have landed.
- **FR-1009**: At most one process refreshes the shared X login at a time. A process that waited uses the
  token the other one obtained.
- **FR-1010**: Each recurring bug class (A, D, E, H in the assessment) has a regression test that asserts
  the rule across all of its paths, not on one of them.
- **FR-1011**: No other behaviour changes. Caps, the reply wording, the routing rules, the mention ledger and
  the feed are untouched. The intended changes are listed under "Behaviour that changes".

### Behaviour that changes (intended)

1. A fix under the bot's answer keeps the handles the author typed (FR-1001).
2. An edit found at lock, and a hand recheck, are read without the reply prefix, the bot's handle and links
   (FR-1001).
3. The home page, the weekly record and the status page count corrected claims by their corrected outcome
   (FR-1004).
4. A stake verdict corrected after confirmation, before it is written to the chain, is not written; its stakes
   refund at the timeout (FR-1006). After it is on the chain: spec 011.
5. A hand recheck with posting on respects STOP and the allowlist, and joins the claim's thread (FR-1007).
6. No false "verdict owed" alert for an author who sent STOP (FR-1008).

### Key Entities

- **Post reading**: one post as the bot reads it, with the views each step uses: routing, the model's text,
  and the post as written. It is never stored (INIT_SPEC §6.9).
- **Published verdict**: per claim, the outcome every surface shows and settlement pays on, whether it was
  corrected, and who decided it.
- **Withheld verdict**: a final verdict deliberately not posted, and why.

## Success Criteria

- **SC-1001**: The same post shape gives the model the same text on all six paths (one test, six cases).
- **SC-1002**: For a corrected claim, every listed surface (eight) reports the corrected outcome (one test).
- **SC-1003**: 0 settlements of a withdrawn outcome when the correction lands before the verdict is written to the
  chain (worker test).
- **SC-1004**: 0 posts to an author who sent STOP across every notice path, and 0 "verdict owed" alerts for
  them (one test per path, plus the audit).
- **SC-1005**: 1 refresh call for 2 concurrent expired-token requests.
- **SC-1006**: The full baseline still passes: type check, 225+ unit, 263+ integration, 52+ Python tests,
  formatting and lint.

## Compatibility and migration

- One additive database migration: the published-verdict view with its grants, the VOID rule (checks new
  rows only) and the withheld-verdict record. Its rollback is written beside it. It is applied before the
  deploy, as every migration is.
- The settlement worker and the status page read the view in the same deploy. A worker still on the old code
  behaves exactly as it does today.
- No data is rewritten or deleted.

## Assumptions

- **Follower account (open question 1, for the owner)**: the account is still read from the whole post,
  including X's reply prefix, so no claim changes subject. Reading it from the typed text only would follow
  the 2026-12-04 rule ("the prefix is not a tag"), but would change which account some replies are about.
  It is left for the owner to decide.
- **Edit at lock loses the summon's words (open question 2)**: a claim recorded from "@vaticeno this, by
  Friday" under one's own post was judged with "by Friday" as context. An edit found at lock is judged
  without it, because the words are not stored. Re-reading the summon would cost one paid read per edit. It
  is left as is and named here.
- Moving the mention ledger from its file into the database is the natural next step (target.md). It is
  out of scope: no defect was traced to it.

## Out of scope

Merging the per-path reply ledgers into one table; splitting the mention router; cost-recording helpers;
any change to commands, caps, reply texts, gates, the resolver's rules or the feed.
