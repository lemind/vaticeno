# Feature Specification: An account with its own voice and measurable site traffic

**Feature Branch**: `005-x-growth`

**Created**: 2026-11-06

**Status**: Draft

**Input**: Owner, 2026-11-06: turn @vaticeno from an account that reposts sports news into one with its own
voice, original posts, relevant followers and people who start tagging it — "The world makes predictions.
Vaticeno keeps score." And: there are no statistics at all; at least count who opens the site, free and not
stored on our own server (Cloudflare Web Analytics, owner's choice). Decision record: `docs/decisions/008-x-growth.md`. Tone and series:
`docs/content-rules.md`.

The owner's brief predates Stage 4 going live and asks that real-money wagers not be presented as live. They
are live now (spec 003 Stage 4, no legal gate: owner 2026-10-29); this spec keeps the brief's intent — the
account does not promote wagering — and drops the outdated premise.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Count who opens the site (Priority: P1)

The owner asks how many visits and page views the site had this week, which pages were viewed and where the
visits came from, and gets numbers: per day, claim pages versus the front page versus wager pages, how many from X.
Aggregate traffic, not a count of people.

**Why this priority**: every other story here is judged by whether people arrive; today nothing is counted.

**Independent Test**: open three public pages from a browser, one through a t.co link; within the hour the
dashboard shows the three page views and nothing from the status page, and t.co as the referrer when the browser
sent one (an in-app browser may not; that visit counts as direct).

**Acceptance Scenarios**:

1. **Given** a public page (front, claim, wager, author), **When** anyone opens it, **Then** the visit is counted
   by Cloudflare's free analytics, with no cookie set and no consent banner shown.
2. **Given** a week of visits, **When** the owner opens the Cloudflare dashboard, **Then** it shows visits and
   page views per day, top pages, referrers (X via t.co, search, direct) and countries.
3. **Given** the status page, **When** the owner opens it, **Then** nothing is counted: the script is on public
   pages only.

---

### User Story 2 - A profile that says what Vaticeno is (Priority: P1)

A visitor opening the profile understands in five seconds that Vaticeno records predictions and checks them,
and sees a pinned post that shows how to use it.

**Why this priority**: every other post sends people to the profile; today it reads as a sports repost feed.

**Independent Test**: someone who has never heard of Vaticeno reads the profile and says what it does and how to
use it, without opening anything else.

**Acceptance Scenarios**:

1. **Given** the drafted bio, **When** the owner applies it, **Then** it states what Vaticeno does, keeps X's
   "Automated" label and names the operator (constitution VI), and links only to vaticeno.n30sk.cc.
2. **Given** the drafted pinned post, **When** the owner pins it, **Then** it shows one complete example ("BTC
   above $100k by 31 Dec" → RECORDED → HIT/MISS/VOID) and how to tag the bot.

---

### User Story 3 - Originals on a calendar (Priority: P1)

Four or five times a week the account posts something of its own: what makes a prediction checkable, an event
coming up whose outcome will be public, a principle, the week's numbers. The owner approves each post once, with
its date, and the bot posts it on that day.

**Why this priority**: it is the account's voice; the queue ran dry on 19 Oct and nothing of its own has gone out
since. **Dropped 2026-11-09 (owner)**: the one-liners said nothing; the queue stays empty and is not refilled. The
code stays, and its daily run keeps only the Friday quiet-week alert.

**Independent Test**: queue three posts dated Monday, Wednesday and Friday and one undated; over the week each
dated post goes out on its day, the undated one on the first free day, and nothing posts twice.

**Acceptance Scenarios**:

1. **Given** a queued post with a date, **When** that day's run comes, **Then** it is posted that day, ahead of
   undated posts.
2. **Given** a dated post the run could not post on its day (server down, X refused), **When** the next day
   comes, **Then** it is not posted late; the owner is alerted. A radar of last week's events is worse than none.
3. **Given** an undated post and no dated one for today, **When** the run comes, **Then** the oldest undated post
   goes out, as today.
4. **Given** a post over X's length limit, or carrying anything the constitution forbids in the bot's own text,
   **When** the owner queues it, **Then** it is refused at once, not on the day.
5. **Given** a Friday on which fewer than three own posts (queued, event, digest or record) went out in the past
   7 days, **When** that day's run comes, **Then** the owner is alerted once with the count. An empty queue alone
   alerts nothing: the bot's event posts fill free days. The daily `feed.queue_empty` alert that became noise goes.
6. **Given** an Event Radar post, **When** the owner queues it, **Then** it must carry its date, its source link
   and when it was last checked; the link stays in the queue for the owner's fact-check and never in the post.
7. **Given** an Event Radar post last checked more than 7 days before its date, **When** its day comes, **Then**
   it is held, not posted, and the owner is alerted to check the event again.

---

### User Story 3a - Event posts by the bot (Priority: P1)

Every day, with nothing else to post (owner, 2026-11-16: no queue to fill), the bot announces a major event coming up in a random topic —
"Wimbledon final is scheduled for 12 Jul in London. Have a call? Tag Vaticeno before it starts." — having found it
with a web search and confirmed it in two independent sources itself. The owner does nothing.

**Why this priority**: it is most of the account's own voice, and the owner only adds predictions sometimes.

**Independent Test**: with stub search answers, a topic whose event two pages confirm posts once from the template;
one page, or two that disagree on the date, posts nothing and tries the next topic; the same event never twice.

**Acceptance Scenarios**:

1. **Given** a free slot, **When** the run comes, **Then** at most one event post goes out, from the template.
2. **Given** an event only one readable page confirms, **When** it is checked, **Then** it is not posted.
3. **Given** three topics without a confirmed event, **When** the run ends, **Then** nothing is posted that day.
4. **Given** an event already posted, **When** it is found again, **Then** it is skipped.

---

### User Story 4 - The week's record, posted by the bot (Priority: P2)

On Monday the account names the recorded claims coming due this week; on Friday it posts the past week's
counts — recorded, came due, hit, missed, void. This is spec 002 User Story 4, specified and never built.

**Why this priority**: it is the only content no other account can post, and it costs no AI call.

**Independent Test**: as spec 002 User Story 4 states it.

**Acceptance Scenarios**: spec 002 User Story 4, scenarios 1–7, unchanged; Monday and Friday are the fixed days.

---

### User Story 5 - A network worth reading (Priority: P2)

The account follows 35–40 real accounts in sports, crypto and markets, politics, and forecasting, added 5–10 a
week, sorted into three X Lists, so its timeline is where the predictions it can record are made.

**Why this priority**: it is how the account finds conversations to join and events to post about; it is also
the source of future pool accounts.

**Independent Test**: every recommended account has an exact handle, a profile URL that opens, a post in the
last 14 days and a stated reason; none is invented.

**Acceptance Scenarios**:

1. **Given** the research list, **When** the owner reviews it, **Then** each entry names the account, its exact
   handle and URL, category, audience size where X shows it, its last post date and why it is useful, ranked
   within its category.
2. **Given** a week, **When** the owner follows, **Then** it is 5–10 accounts by hand, never mass-follow, follow
   back or follow-unfollow.

---

### User Story 6 - Know what works (Priority: P3)

Every Friday the owner sees one short review: followers and profile visits (from X's own dashboard), site visits
and visits from X (US1), people other than the owner who tagged the bot, claims recorded, and which posts did
best — and changes next week's mix from it.

**Why this priority**: it decides what to keep doing; it needs the other stories running first.

**Independent Test**: one week's review is produced from the three sources with no number guessed.

**Acceptance Scenarios**:

1. **Given** a week, **When** the review is made, **Then** active authors (who tagged the bot this week) and
   first-time authors (never before this week) are counted from the database, the owner excluded, free; the rest
   is read, not estimated.
2. **Given** the owner's hand-made quote posts, which the database never sees, **When** the share of own posts is
   reported, **Then** it includes the count the owner reads from X's dashboard, or is not reported at all.

### Edge Cases

- An event in a queued radar post is moved or cancelled before its day: the weekly review catches it and the
  owner removes or replaces the post (`content:queue -- remove`); the bot does not check event dates itself.
- A post's wording would read as a tip or a promise ("will", "lock in your win"): the owner's review catches it;
  the bot only enforces what code can (length, tags, links).
- A pool account changes hands or turns spammy: the owner removes it from the pool, as today.
- Cloudflare's script is blocked or down, or an ad blocker or privacy browser stops it: the page works as before;
  that visit is not counted. Traffic is undercounted, and the review says so.
- A browser or X's in-app browser sends no referrer: the visit counts as direct. Visits "from X" are a floor.
- The owner opens the site often: the owner's own visits are counted like anyone's. The status page is left out.

## Requirements *(mandatory)*

### Functional Requirements

**Site analytics (US1)**

- **FR-001**: Every public page (front, claim, wager, author) carries Cloudflare Web Analytics' one-line script,
  with the site's token from configuration; no token, no script. The site stays where it is: no DNS move, no
  proxy. What it measures is aggregate traffic — page views, visits, paths, referring hosts, countries, devices —
  never who a visitor is.
- **FR-002**: Nothing is stored on our server or in our database; the numbers live in the owner's Cloudflare
  account. The script sets no cookie and no local storage, so no consent banner is added for it.
- **FR-002a**: The site carries a short privacy note: aggregate, cookie-free traffic analytics by Cloudflare, used
  only to measure traffic, never joined to an X account, a wallet or a prediction.
- **FR-003**: The status page carries no script.
- **FR-004**: It is the second browser script on the public pages and the first from outside. Loaded async, so a
  blocked or slow script never delays or breaks a page. It cannot be pinned with subresource integrity
  (Cloudflare does not version it). If the site ever sends a content security policy, it allows Cloudflare's
  beacon host for scripts and connections. Query strings are not recorded, so no campaign tags.

**Profile and network (US2, US5 — by hand)**

- **FR-005**: Bio, pinned post, header, follows and X Lists are drafted for the owner and applied by the owner in
  the X app. The bot never follows, unfollows, lists or pins.
- **FR-006**: Every recommended account is checked on X before it is listed: exact handle, profile URL, a post in
  the last 14 days. None is taken from memory or an old search result.

**Originals and cadence (US3, US4)**

- **FR-007**: A queued post is text the owner wrote or approved word for word; the bot edits nothing in it. The
  digest and record posts are fixed templates over counts and slugs (spec 002 US4). Event posts are the bot's own
  (FR-019–FR-023), and the only posts it composes, from a fixed template.
- **FR-008**: A queued post may carry a date. On its day it goes out ahead of undated posts; a dated post missed
  on its day is never posted later, and the owner is alerted once for it — also when the server was down for
  days, since a marker on the post, not the date of yesterday, decides.
- **FR-008a**: An Event Radar post carries, in the queue only, its source link and the date it was last checked;
  one last checked more than 7 days before its date is held and the owner alerted.
- **FR-009**: One original a day, whichever kind: a queued post, an owner's-call post, the Monday digest or the
  Friday record share the day's slot. A digest with nothing to say leaves it free. Dated posts are not put on
  Mondays or Fridays. The target, 4–5 originals a week, counts all four kinds.
- **FR-010**: One quiet-week alert: on Fridays, if fewer than three own posts (queued, event, digest or record)
  went out in the past 7 days, the owner is alerted once with the count. An empty queue alone alerts nothing, since
  the bot's event posts fill free days. Once a week the owner glances at what went out and what is queued.
- **FR-011**: Pool reposts stay at two a day (owner, 2026-11-06), but curated: a post is reposted only if it fits
  the repost policy — a public prediction or forecast; an upcoming event with a checkable outcome; a significant
  development in sports, crypto, markets or politics; an official result that settles a public event. Never
  highlights, routine results, memes, partisan argument, crypto hype, unrelated breaking news, or anything
  promoting betting. A cheap model call sorts each candidate into one of those kinds or "none"; the bot reposts
  the best fit, tries one other account if nothing fits, and otherwise skips the slot. No fit, no repost.
  **Narrowed 2026-11-09 (owner)**: one repost a day, and only an upcoming event; no one else's predictions,
  results or developments. Cheaper, and the account stays about what is coming.
  **Found by search, 2026-11-09 (owner)**: the commentators of the old pool almost never announce events (two
  runs, six accounts, none). Each day one X search covers a group of fields by weekday — the accounts that do
  announce events in them (organisers, insiders, promoters, fan and preview accounts), announcement words, the
  last 48 hours, a floor of likes — and the most-liked event among the results is reposted; nothing → the next
  group in the list, and so on through every group; still nothing → no repost. **Amended 2026-11-21 (owner)**:
  launches and awards are not betting and rarely happen, so that group is dropped; Saturday searches the weekend's
  football and rugby, from accounts no other day searches; the walk through the groups stops at the feed's daily
  spend cap. Only an event whose outcome people bet on counts (a match, fight, race,
  tournament, election or rate decision); a launch, an awards night or an unclear teaser never does. A sponsor's tag on an announcement does not exclude it (owner:
  our stakes are between friends, not a rival bookmaker); a post whose point is odds, tips or a betting offer
  still does.
- **FR-011a**: Following an account does not make its posts repostable; the repost sources are an owner-chosen
  list, by field, kept in the repo (the old spec 002 FR-001 pool is retired).
- **FR-012** (**digest withdrawn 2026-12-07, owner**; the record post stays): Spec 002 User Story 4 (deadline digest and record counts) is built as written, on Monday and
  Friday.
- **FR-013**: Formats: Event Radar (a scheduled event with a public outcome, "scheduled for", never "will"),
  Explainers (what makes a prediction checkable), the record (US4), and Calls Worth Watching (another person's
  public prediction, quote-posted by the owner by hand and marked "not recorded by Vaticeno"). Calls Worth
  Watching are the owner's own act in the X app, not the bot's feed: constitution VI's fixed pool limits what the
  bot reposts, not what the owner quotes. X refuses such quote posts from the API anyway (spec 002 FR-004).
- **FR-014**: Calls shown from a list (owner, 2026-11-06; constitution VI 2.9.0): the account may show a recorded
  prediction — terms after the lock, verdict after the deadline — only when its author is on the list, never
  otherwise. Each post is written and approved by the owner once that fact exists, then queued; it names the
  claim by its slug, never @mentions the author, and reads as the author's call recorded on Vaticeno ("CALL ·
  recorded on Vaticeno"). Every call of that author in a period is shown, misses included, never only the hits.
- **FR-014a**: The list is configuration and holds the X user ids of the accounts the owner names (FR-014b); checked when a post is
  queued and again when it goes out. Removing an id holds that author's queued posts and deletes nothing already
  out. How anyone else gets on the list is decided later. Whether a claim carries money is not checked for now
  (constitution VI: the money rule is set aside while the account grows).
- **FR-014b**: Verdict reposts (owner, 2026-11-19; constitution VI 2.10.0): once a day the account reposts one of
  its own verdict replies whose author is on the list — the newest not yet reposted, from the last seven days,
  whatever the outcome; never a verdict since corrected, never an author who sent STOP, never the same reply twice. One a day, on its own daily
  cap. The list now holds the owner and @NeonSkeld (by X user id).

**Voice**

- **FR-016**: Posts are in English; direct, a little playful, sceptical of vague predictions, neutral about
  teams, parties and market direction. Never a tip, odds (except a reply to `odds`, spec 006, and FR-025), "bet now", "to the moon", fake urgency or a
  prediction of Vaticeno's own (constitution VI; `docs/content-rules.md`).
- **FR-017**: Wagers are described accurately when asked about — live, in USDC or USDT, no fee — and never
  promoted in the account's own posts.

**Measurement (US6)**

**Automated event posts (owner, 2026-11-06)**

- **FR-019**: On days the slot is free (no digest, record or queued post), the bot draws a topic (in season, never
  the last; `src/content/topics.ts`, weighted: sports 3, politics and awards 0.5, so nearly every post is sport;
  owner 2026-11-28; only topics bookmakers price, FR-021a, so crypto, central banks, economic data, earnings, tech
  and space were dropped, owner 2026-12-26) and asks a model with web search for the nearest major scheduled
  event in it, 3–10 days ahead: its name, date, place, and the pages that state them.
- **FR-020**: The event is accepted only if the code itself reads at least two independent pages (different
  sites) that both give the event's name and date; otherwise another topic is tried, at most three, then nothing
  is posted that day. A page that cannot be read does not count. When the search's own links confirm fewer than two
  sites, one more search of our own for that event is read before the topic is given up (2026-11-19). The model
  proposes; code decides (constitution II).
- **FR-021**: The text is a fixed template with three slots — event, date, place — the bookmakers' odds line
  (FR-021a) and one of a few fixed closing lines ("Have a call? Tag Vaticeno before it starts."). No other model
  text, no link, no @mention, no hashtag, no prediction; "scheduled for", never "will". Checked like every own-feed
  post; the slots are checked before any paid call.
- **FR-021a**: An event is posted only when bookmakers price it (owner, 2026-12-26: an event nobody takes bets on
  gives nothing to stake). After the two pages confirm it, the odds command's lookup (spec 006) runs on it; unless it
  finds this very event (the key words of its name and ours agree) upcoming with at least two outcomes priced by
  two bookmakers, the topic is given up like an unconfirmed one, and the owner's no-event email says which: no
  bookmaker prices it, the odds are for another event, one source only, or the search did not run. An event no
  bookmaker prices, or already under way, is kept as skipped (it holds no slot) and not looked up again for three
  days. The post carries the odds on their own line, "Odds: …", written as the odds reply writes them, between the
  sentence and the closing line; names are cut shorter, then fewer outcomes named and the rest given as one range,
  and each closing line is tried, until the whole post fits. The odds are the bookmakers', not a prediction of ours
  (constitution VI 2.15.0). Their calls are feed costs, under the cap.
- **FR-022**: The same event is never posted twice; its name and date are kept as the post's payload (our own
  derived data, not page text: constitution V).
- **FR-023**: Every model, search and page read is cost-logged; the feed's daily spend cap covers them. Event posts
  respect `FEED_DRY_RUN`. A wrong post is deleted by hand (`post:delete`).
- **FR-024**: Each event post may carry one AI-generated poster (owner, 2026-11-06; tried with the cheapest model,
  Gemini 2.5 Flash Image, ≈ $0.039 an image). It sells the event (owner, 2026-11-11): the event's name as its title,
  then its date ("SAT 14 NOV") and place, in large bold text; when two sides meet, they face off, each in its
  national flag or team colours. Each poster draws its style and colour scheme at random. The model may misspell a name (trial 2026-11-06 drew "LIEVERPOOL"; accepted,
  owner 2026-11-09). It is a poster for the event, not for Vaticeno: no "Vaticeno" on it. No club crests or brand
  logos (trademarks, and the model draws them garbled), no photo-like real person. The upload signs with the bot's
  OAuth 1.0a keys, since the browser login for `media.write` fails on X's side; its price is UNRECONCILED. A failed
  image never stops the post: it goes out as text.
- **FR-025**: Every weekend, one post on the biggest Hong Kong race (owner, 2026-11-13). The code reads the Hong
  Kong Jockey Club's own race cards for the coming Saturday and Sunday at Sha Tin and Happy Valley and takes the
  race with the richest prize, with its name, day, course and runners from the card. A model with web search only
  prices those runners, as one source quotes them; a horse the card does not name is dropped, and fewer than five
  prices means no post. The poster gives the race, day and course, the five shortest prices ("5:1",
  "13:8"; a quoted fraction is shown as quoted) and one range for the rest ("Rest 14:1–33:1"); never a price of
  our own. The post's text names the race, day and course; the odds are told once, on the poster, and in the
  text only when no poster came back. Friday, with Saturday as the retry; once a weekend, after the owner's queued post, in a second slot when
  that one is taken.
- **FR-025a**: The poster's text is read back before posting (owner, 2026-12-25: the Erica Handicap poster drew
  one horse twice and garbled the rest's range). The title lines must read as the race, day and course, and the
  board as our rows, each once, in any order (a board in two columns), case, spaces, quote marks and the kind of
  dash or colon aside. A wrong poster is drawn once more; a second wrong one, or one that cannot be read, sends the
  post as text with the odds in it, and when those don't fit, no post. An upload that fails sends the odds in the
  text too. Every read is costed with the feed's model spend. The reader is a model and may tidy a single misspelt
  letter: the check is sure of repeats, missing rows and garbles, not of every letter (UNRECONCILED until the
  mismatch logs show it).

- **FR-018**: A weekly review from three sources: X's own dashboard (read by the owner; no paid API read), the
  site report (US1), and the database (claims recorded; distinct authors who tagged the bot, owner excluded).

### Key Entities

- **Queued original** (existing `feed_queue`): text, position, now an optional date; for an Event Radar also its
  source link and when it was last checked, kept for the owner and never posted.
- **Weekly review**: not stored; produced on request from the three sources.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: The owner can read the visits and page views of any day of the last month, and how many visits came
  from X where the browser said so, from the Cloudflare dashboard, within a minute.
- **SC-002**: From week 2 on, at least 4 own posts go out every week; a week with fewer than three raises the
  Friday alert.
- **SC-003**: From week 2, every repost fits the policy (FR-011): the owner's weekly look at what went out finds
  none that should not have.
- **SC-004**: By the end of week 4: profile, pinned post and three Lists in place; 30 or more of the researched
  accounts followed; four weekly reviews made.
- **SC-006**: From week 2, the owner records at least 2 predictions a week through the bot.
- **SC-005**: By the end of week 4, at least one person other than the owner tags the bot with a prediction in
  a week (from 0 today). A target to steer by, not a promise.
- **SC-007**: After a month, someone opening the profile can say what Vaticeno does, sees real examples of it
  working, and has a reason to follow — checked with two people who have never seen it.

## Assumptions

- The owner posts, quotes, follows and pins by hand; this spec only drafts those. Nothing here posts from a
  keyword search or replies unsolicited.
- X's dashboard (profile visits, impressions) is read by the owner; the X API's analytics are paid and not used.
- Cloudflare Web Analytics is free and works without moving the site to Cloudflare (owner's choice, 2026-11-06);
  the owner creates the Cloudflare account and its site token.
- The 280-character limit applies to queued originals, as today; an Event Radar of several events is split
  over days, or posted by hand.
- Out of scope: paid promotion, follow automation, AI free text in posts (event posts are a template with
  slots), images for now (FR-024), a public stats page.
