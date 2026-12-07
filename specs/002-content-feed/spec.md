# Feature Specification: Content feed

**Feature Branch**: `002-content-feed`

**Created**: 2026-10-05

**Status**: Draft

**Input**: Owner: the account's own feed must not be empty. Twice a day, repost the latest post of an
account from a fixed, weighted pool; sometimes quote it with a verified quote or a joke instead. Plus
owner-written originals. Overall goal: spend as little money as possible. See
`docs/content-rules.md` for identity, tone and the pool with its weights.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Pool reposts (Priority: P1)

Twice a day the bot picks one account from a fixed pool of 15, by weight (higher-scored accounts come up
more often), takes its latest eligible post (not a reply or repost, at most 48 h old, never posted by us
before) and reposts it; if the account has none, another account is picked. About 1 time in 10 it quote-posts that post instead:
half of those with a verified quote that fits it, half with a short AI joke about it.

**Why this priority**: the profile needs visible, on-brand activity before anyone is invited, and this
needs no writing from the owner.

**Independent Test**: over many simulated picks, accounts come up in proportion to their weights, never
the same account twice in a row, never the same post twice, at most 2 a day.

**Acceptance Scenarios**:

1. **Given** the pool and weights, **When** 1,000 picks are simulated, **Then** each account's share is
   within a few points of its chance in the table.
2. **Given** the bot reposted @OptaJoe last time, **When** the next pick is made, **Then** it is another
   account.
3. **Given** the picked account's latest post was already reposted, or is older than 48 h, **When** the
   run happens, **Then** another account is picked (at most 3 tries; then nothing that run).
4. **Given** a quote-post turn and no verified quote can be fetched, or the joke breaks a rule, **When**
   the run happens, **Then** the post is reposted plainly instead.
5. **Given** dry-run mode (the default in code, off on the server), **When** a post is picked, **Then** it
   is recorded and logged for the owner, not posted.

---

### User Story 2 - Owner-written originals (Priority: P2)

The owner keeps a list of original posts (ON THE RECORD principles, HOW IT WORKS, jokes). The bot posts
the next unposted one at most once a day, at a varied time. No AI writes these.

**Why this priority**: originals carry Vaticeno's own voice and cost nothing to post besides X's fee.

**Independent Test**: with 3 queued posts, three days of runs post each once, in order, and then stop.

**Acceptance Scenarios**:

1. **Given** a queue of posts, **When** the daily slot comes, **Then** the next one is posted and marked.
2. **Given** an empty queue, **When** the slot comes, **Then** nothing is posted and the owner is alerted.

---

### User Story 3 - Receipts (WITHDRAWN 2026-10-07)

Built and run for two days, then withdrawn by the owner: a verdict is answered in the claim's thread and
nowhere else. A hit or a miss belongs to the person who predicted it, so the feed does not repeat it.

**What this means**: the feed is pool reposts and the owner's own posts. Verdicts still go out once, as a
reply in the claim's thread (constitution VI 2.3.0), which is the only place anyone is told the result.

---

### User Story 4 - The record as the feed (Priority: P2)

Between reposts the profile gives nobody a reason to follow it. The one thing Vaticeno has that no news
account has is its own record: what is on the record right now, what comes due soon, and how the
predictions it has judged have turned out in aggregate. Up to five of each a week, Monday to Friday,
both written from the database, neither naming a person and neither repeating a single verdict. Five is
a ceiling, not a quota: a day with nothing new to say produces nothing.

**Why this priority**: it is the only own-feed content with an edge — a news post about a hurricane
competes with every wire service, and a post about three predictions coming due on Friday competes with
nobody. It is also the only own content that never runs out, because the database writes it. One X post
each, no AI call.

**Independent Test**: with claims seeded across a week, each run produces one post of the right shape or
nothing at all, never two of a kind in one day, never the same content twice, and no post names an
author or carries a link.

**Acceptance Scenarios**:

1. **Given** locked claims whose deadlines fall in the next 7 days, **When** the digest runs, **Then**
   one post lists them by slug and date, and says nothing about who predicted them.
2. **Given** no claim comes due in the next 7 days, **When** the digest runs, **Then** nothing is posted
   and nothing is alerted — an empty day is not a fault.
3. **Given** every claim due this week was named in a digest within the last 7 days, **When** the digest
   runs again, **Then** nothing is posted: a claim is named at most once a week, however often the job
   runs.
4. **Given** a week's resolutions, **When** the record post runs, **Then** it states the counts only
   (recorded, came due, hit, miss, void), with no slug and no claim singled out.
5. **Given** the counts are the same as the last record post's, **When** the job runs, **Then** nothing
   is posted — the same numbers are not news twice.
6. **Given** either kind has already gone out today, **When** its job runs again, **Then** the database
   refuses the second reservation.
7. **Given** any generated line would carry an @mention, a link or a hashtag other than a claim's slug,
   **When** it is checked, **Then** nothing is posted that run.

**Out of scope**: posts about events Vaticeno has not recorded. An outcome post the owner wants to make
goes into the existing queue as an owner-written original (US2); the bot does not write news.

### Edge Cases

- A pool account is renamed, suspended or protected: skip it, alert once, keep the rest (accounts are
  kept by numeric id, so a rename alone changes nothing).
- The latest post is a reply or a repost: not requested from X, so never picked.
- X rejects the repost or quote post (duplicate, rate limit): logged, not retried (one attempt per post);
  the day's slot is freed for the next run.
- The same post is picked by two runs at the same time: posted once.

## Requirements *(mandatory)*

### Functional Requirements

- **FR-001**: The pool is a fixed list in configuration (numeric account id, handle, weight), owned by
  the owner; the bot never adds accounts. Weights are in `docs/content-rules.md` ("Repost pool").
- **FR-002**: Two runs a day at varied times; each picks one account at random by weight, never the
  account of the previous run, reads only that account's latest posts (no replies, no reposts) and takes
  the latest eligible one (≤ 48 h old, not posted by us before). None → pick another account, at most 3
  tries per run.
- **FR-003**: About 9 runs in 10 repost the latest post plainly; no AI call. **Changed by spec 005 (FR-011,
  2026-11-06)**: every run reposts, and a lite-model call picks the post that fits the repost policy among the
  account's eligible ones; nothing fits → one other account → else no repost.
- **FR-004**: **Blocked by X since 2026-10-05**: quoting a pool account's post is refused with 403
  ("You can only reply to or quote posts where you are mentioned or are the author"), so every pool run
  reposts plainly, and Vaticeno's own words appear only on posts it wrote itself. If X's access
  changes, this returns as written: about 1 run in 10 quote-posts instead: half the time with a verified quote (the same
  checked source as the `quote` command, the AI only picks the topic), half the time with a short AI joke
  about the post. Our text: ≤ 200 characters, no tags, links or hashtags, no prediction of its own;
  anything that fails falls back to a plain repost.
- **FR-005**: Caps: at most 2 pool posts and 1 original per day, never the same post twice. **Spec 005 (FR-008–
  FR-010)**: the original slot is shared by queued posts, the digest, the record and event posts; a queued post
  may carry a date, a missed one is retired with one alert, and Fridays alert a quiet week.
  The caps and the never-twice rule are enforced by the database (a post or a day's slot is reserved
  before posting; a second reservation fails), not only by code checks. A post X rejects is never tried
  again, but it frees its day's slot: only posts that went out (or are in flight) count toward a cap.
- **FR-006**: The bot follows every pool account (once, by hand or through the API).
- **FR-007**: Dry-run is the default: picks are recorded for the owner to review and nothing is posted.
  A dry-run pick uses none of the day's cap, but it does count for "never the same account twice in a
  row" and "never the same post twice", so the rehearsal behaves like the real thing. Posting needs an
  explicit switch.
- **FR-008**: Every X read, AI call and post is recorded as a cost — by all three jobs, not only the pool
  one; a daily spend cap stops the whole feed for the day when reached.
- **FR-009**: Nothing is stored from other people's posts except their ids and the account handle.
- **FR-010**: Own-feed posting requires a constitution amendment (VI) before it is switched on.
- **FR-011** (**built in spec 005 T515**: digest Monday 08:17, record Friday 09:47 UTC, in the shared own-post slot; **the digest withdrawn 2026-12-07, owner**: a list of slugs and dates told a reader nothing and cost a post a week): Two kinds of post are written from Vaticeno's own record and from nothing else: the claims
  coming due in the next 7 days (by slug and date) and the past week's counts. Each may go out on up to
  five days a week, at most once a day, Monday to Friday (owner decision 2026-10-09). No AI call, no
  outside source, no link, and no author named — in either post.
- **FR-012**: Neither post states the result of a single claim. Counts are allowed because a count with
  no claim named is not a verdict republished (owner decision 2026-10-09, constitution VI 2.6.0).
- **FR-012a**: **Set aside by constitution VI 2.9.0 (2026-11-06)** until revisited; no money filter is built. A claim that carries money is never the subject of an own-feed post — not by name in the
  digest, not inside a count. The account does not advertise a wager it is also judging (owner decision
  2026-10-09). Until staking exists, no claim is excluded; the filter ships with the field that marks
  one.
- **FR-013**: Nothing new to say produces no post and no alert, and the database holds each kind to one
  a day the same way it holds the other feed posts to their caps. "Nothing new" is defined, not judged:
  a claim is named in at most one digest in any 7 days, and a record post whose counts match the last
  one's is not posted. Five a week is therefore a ceiling that a quiet week never reaches.

### Key Entities

- **Pool account**: numeric id, handle, field, weight, enabled.
- **Feed post**: kind (repost, quote, original; receipt — a plain repost of our own verdict reply, one a day, spec 005 FR-014b), day and
  slot, source post id or queue item,
  posted id, time. One row per source post and one per day's slot.
- **Queue item**: owner-written text, order, posted at.

## Success Criteria *(mandatory)*

- **SC-001**: Of the first 10 live picks, the owner keeps at least 8, and at most 2 are off-topic (not
  sport, crypto, forecasting, statistics or science). Checked on the posts themselves, not in a rehearsal
  (owner decision 2026-10-05): dry-run mode stays available, but going live needs no dry-run week.
- **SC-002**: The whole feed costs under $4 a month at full caps (X reads, posts and AI together),
  counting a repost at the post price ($0.015) until X's repost price is measured; UNRECONCILED until
  the dry run measures X's prices.
- **SC-003**: A visitor to the profile sees at least 10 own or curated posts before the first invite.
- **SC-004**: Text Vaticeno adds (quote lines, jokes, originals) never contains @mentions
  or links, never makes a prediction of its own, and carries no hashtag other than the claim's own slug
  (`#ab12c`, constitution VI 2.4.1). Reposting another account's post is allowed.

- **SC-005**: Two weeks after these posts start, the owner can say whether they moved anything —
  followers, profile visits or replies. If they did not, they stop; the feature is judged on that, not
  on how regularly it posted.

## Assumptions

- The pool is the 15 accounts in `docs/content-rules.md`; `@CryptoHayes` (unavailable on X),
  `@ESPNStatsInfo` (the handle now carries a betting brand, not ESPN), `@_1woonomic` (dormant),
  `@saylor` and `@PeterSchiff` are left out. A handle can change hands, so the owner checks an account before it joins the pool.
- Reposting a pool post as-is is the owner's editorial choice: the latest post is reposted without an
  AI check, so the pool itself is what keeps the feed on-brand.
- X allows automated reposts and quote posts when they are not bulk, aggressive or spammy.
- Originals are written by the owner; no AI-generated original posts in this feature.
- Reading X through another service (Grok search) costs the same per post, and scraping is not
  allowed; the X API is the only source.
