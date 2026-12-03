# Implementation Plan: An account with its own voice and measurable site traffic

**Spec**: [spec.md](spec.md) · **Decision**: `docs/decisions/008-x-growth.md` · **Tasks**: [tasks.md](tasks.md)

## Summary

Most of this feature is editorial work done by hand: a profile, a network of accounts, a calendar of posts. The
code is small and sits on what spec 002 built: the queue gets dates, a source link and a last-checked date; the
own-post job picks today's dated post first, never posts a missed one late, holds a stale event post, and alerts
once on a quiet week instead of every day; the pool keeps two reposts a day but reposts only what fits the repost policy; spec 002 US4 (deadline digest,
record counts) is finally built, for Monday and Friday; a free weekly review command counts what the database
knows. Site traffic is Cloudflare's script on the public pages, already written.

## Technical Context

Node 22, TypeScript, Fastify, Drizzle on Postgres; `src/content/` (spec 002) and `src/cli/content-queue.ts`. No
new dependency: Cloudflare's beacon is a script tag served by Cloudflare, not a package. One migration.

The feed jobs (pool, original, digest, record, event) run from systemd timers since 2026-11-09 (owner: a stopped
bot must not stop the feed): `deploy/vaticeno-content@.service` + one `vaticeno-content-<job>.timer` each, installed
by `deploy/deploy.sh`, running `npm run content:job -- <job>`. Times stay in `SCHEDULES`; a test keeps the timers equal.

## Constitution Check

| Principle | How this passes |
|---|---|
| IV Speak only when spoken to | the bot adds no reply, no follow, no mention; follows, Lists, quote posts and replies are the owner's, by hand |
| V IDs, not text | the queue is the owner's own text, already allowed (spec 002); its new source link is a link, not content; nothing from X is stored |
| VI Platform policy | 2.10.0: a claim's terms and verdict are shown only for an author on the owner's list (the owner and @NeonSkeld for now), and a listed author's verdict reply is reposted, one a day; the digest's slug-and-date line is not such a post; the money rule set aside for now; no @mention, no link, no hashtag but the slug in feed text; caps unchanged |
| VII Boring | one migration, one config list, one CLI; no new package; the beacon is the pages' second script, loaded async, off unless configured |

## Site traffic (done, not deployed)

`CF_ANALYTICS_TOKEN` (32 hex, optional) in `src/config.ts`. Set, `buildServer` adds one `onSend` hook: every
`text/html` response gets the beacon before `</head>` and the privacy line before `</main>`. One hook rather
than a parameter on every page renderer: the pages stay pure, and no global. The status page is another
service and never sees it. Go-live: the token into the server's `.env`, then a deploy.

## The queue (US3)

Migration `drizzle/0027_feed_calendar.sql` (003's wallet links move to 0028) adds to `feed_queue`:

| Column | Meaning |
|---|---|
| `post_on date` | the day it goes out; null = any free day, in position order |
| `source_url text` | an Event Radar's source, https only (CHECK); for the owner's fact-check, never posted |
| `checked_on date` | when the owner last confirmed the event; required with `source_url` (CHECK) |
| `missed_at timestamptz` | set when a dated item's day passed unposted and the owner was alerted; retires it |

Daily run (`src/content/original-run.ts`), in order:

1. Every dated item whose day has passed, unposted and with `missed_at` null: set `missed_at`, alert
   `feed.dated_missed` once each. Recoverable after downtime: the marker, not "yesterday", decides.
2. If the day's original slot is already taken (the Monday digest or Friday record went out, below), stop.
3. A dated item for today → post it, unless held: a `source_url` with `checked_on` more than 7 days before
   `post_on` (`feed.radar_stale`), or a named claim that fails the guard (below, `feed.claim_held`).
4. Otherwise the first undated, publishable item by position, as today.

**One daily cap for every original.** The digest and record posts take the same day slot as a queued original:
in the generated `cap_group`, `digest` and `record` join `original`, so the existing unique index allows one of
them a day. A digest with nothing to say posts nothing and leaves the slot free. `content:queue -- add --on`
refuses a Monday or Friday date while US4 runs, so a dated post is never crowded out. The week is then 3 queued
originals plus the 2 record posts: the 4–5 originals of FR-009.

Quiet-week alert without state: every Friday run counts own posts that went out in the past 7 days (`feed_posts`
kinds `original`, `event`, `digest`, `record`, status posted); fewer than three → `feed.quiet_week` once with the
count. An empty queue is normal now — event posts fill free days — so it alerts nothing; `feed.queue_empty` becomes
a log line.

## The claim guard: a list

A post naming a claim (`#slug`) goes out only if its author is on `FEED_SHOW_AUTHOR_IDS` (configuration; the
owner's X user id alone for now), checked when it is queued and again when it is posted. Off the list: held, not
posted, alerted once (`feed.claim_held`), and counted as unpublishable. Removing an id holds that author's queued
posts; nothing already out is deleted. Nothing checks for money (constitution VI: set aside for now).

`content:queue -- add "…" [--on YYYY-MM-DD] [--source https://… --checked YYYY-MM-DD]` checks everything it can
at once: length, no tags or links in the text (as today), a past date or a Monday/Friday date, a source without a
date and a check date, a named claim whose author is not on the list. `list` shows dates and check dates.

## The owner's calls (FR-014, FR-014a)

`FEED_SHOW_AUTHOR_IDS` in config: the owner's id and @NeonSkeld's. That is the whole permission mechanism for now; how others give permission is
decided later. The owner records predictions through the bot like anyone; the post about one is written by the
owner after the lock or the verdict and queued like any other.

## Verdict reposts (FR-014b)

`src/content/verdict-run.ts`, the `verdict` feed job, daily at 16:29 UTC (`deploy/vaticeno-content-verdict.timer`):
the newest verdict reply of a listed author from the last seven days, not corrected, not reposted before, reposted
plainly as a `receipt` row on its own cap group (one a day). Migration `0028_receipt_repost` lets a receipt carry no
posted id, like a pool repost.

## Event posts by the bot (US3a, FR-019–FR-024)

`src/content/event-run.ts`, every day after the queue run, only when the day's original slot is still free:

1. `drawTopic(month, lastEventTopic)` from `src/content/topics.ts`: by weight, sport first (`pickWeighted`, T524).
2. One grounded model call (`event.v1`, the search the resolver already uses): the nearest major scheduled event
   3–10 days ahead — name, UTC date, place, 2–4 URLs. Zod-validated; malformed → no event.
3. The code reads each URL with the existing page reader and accepts only when two pages on different hosts both
   contain the name and the date. Page text is read and dropped, never stored (constitution V).
4. Not posted before (`feed_posts` kind `event`, payload `{topic, name, date}`; the topic is what the next run's
   `drawTopic` reads as the last) → the template, own-feed text checks,
   reserve the slot, post. Otherwise the next topic; three tries, then nothing today.

Same shape as the resolver: the model proposes, code gates. The text has no free model words.
Images (FR-024) come later: a code-drawn card, after the bot's X login gains `media.write` and the upload price is
measured.

## Curated reposts (FR-011)

Once a day at 09:23 UTC (owner, 2026-11-09). `src/content/repost-groups.ts` holds seven groups of fields, one per
weekday, each with its accounts, announcement words and a floor of likes. `src/content/pool-run.ts` runs one X
recent search for the day's group (`from:` each account, the words, `-is:retweet -is:reply`, `min_likes:N`, last
48 h, 10 posts, newest first; `min_likes` checked by hand on 2026-11-09). Each eligible post (≤ 48 h, never
posted) goes to one lite-model call (`repost.v3`, events people bet on only); only `event` counts, and the one with the most likes + 2 ×
reposts is reposted. None → each next group in the list in turn (`groupsFrom`); none anywhere → no repost, logged.
Saturday is the weekend's football and rugby (no account shared with another day); the launches-and-awards
group was dropped, and the walk stops at the feed's daily spend cap (owner, 2026-11-21). Search takes handles, so
no paid id lookup; the post's `author_id` is its account. Post text is read for the call and never stored
(constitution V).

## The week's record (US4)

Spec 002 T050–T055 as written there, scheduled Monday (digest, morning) and Friday (record, afternoon). Their
kinds and `payload` are already in 0027, so they need no migration of their own. Tasks stay in 002's
tasks.md and are marked there; 005 tracks them by reference.

## Weekly review (US6)

`npm run growth:week [--quotes N]` — free, database only: claims recorded in the last 7 days; **active authors**
(distinct authors who tagged the bot this week) and **first-time authors** (none of their claims before this
week), the owner left out of both; automated posts sent by kind. The four-week share of own posts needs the
owner's hand-made quote posts, which the database never sees: given `--quotes N` (from X's dashboard) it prints
the share; without it, the automated subtotal and "share needs the quote count". X's and Cloudflare's dashboards
are read by the owner; the command prints where.

## Editorial work (by hand, drafted in this folder)

| File | What |
|---|---|
| `content/profile.md` | bio (Automated label and operator kept), pinned post, header note |
| `content/accounts.md` | 35–40 candidate accounts, ranked by category, three Lists; each with a profile URL the owner opens to confirm it (handle lookups stay free: no paid API call) |
| `content/week-01-02.md` | the first two weeks of originals, dated, sources and check dates for Event Radar items |
| `docs/content-rules.md` | rewritten: two channels, formats, the link rule, the owner's calls, the weekly routine |

## Cost

X's rate card (docs.x.com, checked 2026-11-06): post read $0.005 per resource, Post: Create $0.015, Create with
URL $0.20, content management $0.005. Per week:

| Post | Calls | Cost |
|---|---|---|
| 3 queued originals + digest + record | 5 × Post: Create | $0.075 |
| up to 7 event reposts | each: one or two searches of ≤ 10 posts ($0.05 each) + one lite-model call (≈ $0.001) + the repost ($0.015) | ≈ $0.45–0.80 |
| up to 3 event posts | each: one grounded model call + 2–4 page reads (≈ $0.02–0.05, UNRECONCILED) + Post: Create | ≈ $0.10–0.20 |
| **Total** | | **≈ $0.75–1.20/week**, against ~$0.60 now (curated reposts cost one extra read when the first account has nothing that fits) |

The repost is recorded at the Post: Create price today; X may bill it as content management ($0.005).
UNRECONCILED until checked against our usage. The only AI calls are the event posts' searches.

## Risks

- **The account goes quiet again.** The quiet-week alert and the weekly review only help if the owner acts; the
  review is the routine, not the alert.
- **A stale event post.** Held by the 7-day check, but a cancelled event checked yesterday still goes out; the
  weekly review is the guard.
- **Undercounted traffic.** Ad blockers and missing referrers; the numbers are a floor, and the review says so.
