<!--
Sync Impact Report
- Version change: 2.14.0 → 2.15.0 (2026-12-26, MINOR): VI — an automated event post goes out only for an event
  two or more bookmakers price, and carries their odds on one line beside the template's slots, as the `odds`
  reply writes them, none named, no link (owner 2026-12-26: an event nobody takes bets on gives nothing to stake).
  Spec 005 FR-021a, decision 009. CLAUDE.md version line updated.
- Earlier: 2.13.0 → 2.14.0 (2026-12-26, MINOR): VI — the `odds` reply on a Hong Kong race on the Jockey
  Club's card gives each horse's one price from one source, as the weekly race post does (owner 2026-12-25: the
  bookmaker search found nothing for a race the race post priced). Spec 006 T620b, decision 009. CLAUDE.md version
  line updated.
- Earlier: 2.12.0 → 2.13.0 (2026-12-08, MINOR): VII — Kafka and a Kubernetes cluster allowed on the
  same terms as Redis, RabbitMQ and WebSocket; the event log is a permitted integration between runtimes, since
  every event originates in Postgres; posting stays in TypeScript and goes through the reservation and daily caps
  whatever the number of processes; the second runtime may lock a claim row only with a bounded lock. V — a
  cache of fetched pages from other sites, 10 minutes at most, in memory only and never X, is not storage
  (owner 2026-12-07). Operational constraints — exactly one bot, one publisher and one settlement worker per
  market; page replicas and queue consumers run no scheduled jobs. Decision 011, spec 012 (T1201). CLAUDE.md
  version line updated.
- Earlier: 2.11.0 → 2.12.0 (2026-12-02, MINOR): VII — Redis, RabbitMQ and WebSocket no longer wait for
  a measured trigger: a pet project never reaches one, and running that stack is a goal (owner). Each needs a real
  job and its own spec; ADR 003's correctness rules stay. CLAUDE.md version line updated.
- Earlier: 2.10.0 → 2.11.0 (2026-11-19, MINOR): VI — a reply to the `odds` command may give approximate
  bookmaker odds: the range of two or more bookmakers, none named, no link; nowhere else, and the own feed never
  carries such odds (the weekly race post keeps its own, spec 005 FR-025). Owner decision, docs/decisions/009-odds-command.md,
  spec 006. CLAUDE.md version line updated.
- Earlier: 2.9.0 → 2.10.0 (2026-11-19, MINOR): VI — the owner's list may hold accounts the owner names
  (the owner and @NeonSkeld for now), and a listed author's verdict may be shown automatically: our own verdict
  reply, reposted plainly, at most one a day, newest first and outcome-blind, never a corrected one (owner decision,
  spec 005 FR-014b). CLAUDE.md version line updated.
- Earlier: 2.8.0 → 2.9.0 (2026-11-06, MINOR): VI — one exception to "the feed MUST NOT republish a
  verdict": the terms and verdict of a claim whose author is on the owner's list (for now, the owner alone) may be
  shown, as owner-approved text, no @mention, misses as well as hits. And automated event posts: a scheduled
  event with a public outcome, confirmed by two independent sources the code reads, from a fixed template. The 2026-10-09 money rule is superseded:
  for now a claim carrying money is not excluded; revisited later. The deadline digest (slug and date, no result) is untouched. The owner has given it
  (docs/decisions/008-x-growth.md, spec 005). CLAUDE.md version line updated.
- Earlier: 2.7.1 → 2.8.0 (2026-10-19, MINOR): VI — replies carry no links, except one plain-text
  link to our own domain in the reply to a `wager` command, once per claim (owner decision, spec 003 Story 5).
  Model and web text still never carry one. CLAUDE.md version line updated.
- Earlier: 2.7.0 → 2.7.1 (2026-10-14, PATCH): VII — a pointer to docs/decisions/003-redis-and-rabbitmq.md,
  which names the triggers for Redis and RabbitMQ. Nothing allowed that was not; CLAUDE.md, README.md and
  docs/progress.md updated.
- Earlier: 2.6.0 → 2.7.0 (2026-10-09, MINOR): VII — a second runtime is allowed, narrowly. Python
  for read-only operational services, advisory components the pipeline runs without, and a settlement
  worker that holds a signing key and nothing else; the claim pipeline, the X client and anything that
  posts stay in one TypeScript process; the integration is a table or one optional bounded call, and
  database access is never signing authority. Reason, boundary and reversal in docs/decisions/001-second-runtime.md;
  spec 003 unblocked (T001), CLAUDE.md version line updated.
- Earlier: 2.5.0 → 2.6.0 (2026-10-09, MINOR): VI widened and narrowed in one step (owner decision).
  Widened: the own feed may post counts of verdicts with no claim named — an aggregate is not a verdict
  republished. Narrowed: a claim carrying money is never the subject of an own-feed post. Spec 002 US4,
  FR-011–FR-013, SC-005 and tasks Phase 8 written against it; templates unaffected.
- Earlier: 2.4.1 → 2.5.0 (2026-10-07, MINOR): VI narrowed — the own feed no longer republishes the
  bot's verdicts. A verdict is told once, as a reply in the claim's thread (owner decision): a hit or a
  miss belongs to the author who predicted it. Templates unaffected; spec 002 US3 withdrawn, plan.md,
  tasks.md, CLAUDE.md and README.md updated.
- Earlier: 2.4.0 → 2.4.1 (2026-10-06, PATCH): VI — the claim's own slug may appear as `#slug` in
  an own-feed post; it is an id, not a topic (owner decision).
- Earlier: 2.3.0 → 2.4.0 (2026-10-05, MINOR): IV and VI — own-feed posts allowed (spec 002, owner
  decision): pool reposts and quote posts, owner-written originals, receipts; capped per day; no @mentions,
  links or hashtags in text the bot adds; no prediction of its own; dry-run by default.
- Earlier: 2.2.0 → 2.3.0 (2026-10-04, MINOR): VI — the final verdict is posted once as a reply in the
  claim's thread, under the author's summon (owner decision); part of the same interaction, capped per day.
- Earlier: 2.1.0 → 2.2.0 (2026-09-30, MINOR): IV — STOP lasts until the author tags the bot again
  (owner decision), not permanently.
- Earlier: 2.0.0 → 2.1.0 (2026-09-30, MINOR): VI — mention-triggered replies need no separate X
  approval (owner decision); unsolicited replies stay forbidden.
- Earlier: 1.1.0 → 2.0.0 (2026-09-30, MAJOR): II redefined — no curated site list; the
  judge model rates each page primary/established/weak, code caps primary to the price feed and
  the contract's own source domain; sites earn "known" standing after 5 agreeing final verdicts
  (search hint only). III — entity_gone from a primary source.
- Earlier: 1.0.0 → 1.1.0 (2026-09-29, MINOR): I — lock version + hash recorded, edited
  posts re-checked, never locked against a version they weren't built from; II — official only
  from the curated source policy, highest trust level decides; III — entity_gone needs 3 runs;
  coverage cap 55%.
- Earlier: (template) → 1.0.0
- Principles defined (all new):
  I. The Lock Is Immutable
  II. Checkable by Construction (open topics; gated evidence from several sources; one resolution
      per claim — agree, arbiter, or human review; proof checked in code; no evidence = VOID). Supersedes INIT_SPEC 1.1.1's
      deterministic-only scope.
  I. amended in draft: lock = 15 min after last reply; before lock, amends and tweet edits replace
     the contract with a new [AMENDED] reply; after lock nothing changes.
  III. An Outage Is Never a Verdict
  IV. Speak Only When Spoken To
  V. IDs, Not Text
  VI. Platform Policy Gates Live Behavior
  VII. Boring by Design
- Added sections: Operational Constraints; Development Workflow & Quality Gates; Governance
- Removed sections: none
- Templates:
  ✅ .specify/templates/plan-template.md — "Constitution Check" reads gates from this file; no edit needed
  ✅ .specify/templates/spec-template.md — no mandatory-section change required
  ✅ .specify/templates/tasks-template.md — no new task category required
  ✅ CLAUDE.md — SPECKIT block now points at this constitution
  ✅ AGENTS.md, README.md — consistent; no edit needed
- VI amended 2026-09-30: mention-triggered replies go live without separate X approval.
- IV, VI amended 2026-10-05: own-feed posts allowed, capped, dry-run by default (spec 002).
  ✅ CLAUDE.md updated in the same change; specs/002-content-feed/plan.md Constitution Check satisfied.
- Deferred TODOs: none
-->

# Vaticeno Constitution

Vaticeno is an X bot that locks a public prediction into a machine-readable contract and resolves
it automatically and deterministically on the deadline. Its only product is trust: a referee
nobody can accuse of changing the question or guessing the answer. Every principle below protects
that. `INIT_SPEC.md` is the build spec; where it and this constitution disagree, this document wins
until one of them is amended.

## Core Principles

### I. The Lock Is Immutable

- Once `lock_at` has passed, the contract and deadline MUST NOT change, enforced in the database. Any change
  is a new claim.
- Before lock, an amend or an edit of the original tweet replaces the contract of the same claim and
  is announced in a new `[AMENDED]` reply (the bot never edits its own replies). An edited post goes
  through the same checks; a contract is never locked against a post version it was not built from.
  After lock, nothing changes it.
- At lock, the exact version of the user's tweet (version ID + hash of its text, never the text) is
  recorded and never changes, so "which version did you lock?" always has an answer.
- A claim locks 15 minutes after the last contract reply to its author; a valid amend restarts the
  wait. A deadline that passes before lock MUST end in `expired`. An unlocked contract is never
  judged.
- State transitions are enforced by the database; terminal states never change.

Rationale: if the question can move after it is asked, no verdict means anything.

### II. Checkable by Construction

- Any topic may be recorded, with no category allow-list, but only as a contract that states what
  must happen, by when (UTC), where the answer is read (a named authoritative source) and how "no"
  is established. The model proposes it; deterministic checks accept or reject it.
- Ambiguous meaning is `needs_info`, never a guess (e.g. intraday "touches" MUST NOT be mapped onto
  a daily-close check).
- Every claim is judged from evidence (for prices, the deterministic feed comparison alone;
  otherwise several web sources). Each evidence item must pass gates — source not weak, quote found
  in the fetched page, event inside the window, final result, independent — or it does not count.
- There is no fixed list of sites. Each evidence item has a trust level — primary (the body that
  decides the outcome), established (an outlet with its own reporting) or weak (never counts) —
  rated by the judge model per page, with its reason stored. Code caps it: primary only for the
  price feed or a page on the contract's own source domain (fixed at lock); any other page is at
  most established. One resolution per claim: one passed primary item, or two passed established
  items agreeing, is final; only the highest trust level present decides; disagreement within it
  goes to a model arbiter, which decides with notes or flags the claim for human review; a single
  established item without a primary one is flagged for human review. Models judge only against
  the locked contract.
- Sources earn standing, they are not granted it: a site whose evidence agreed with 5 or more final
  verdicts becomes a known source and is searched first. Standing guides search only; it never
  raises a trust level or decides a claim.
- Evidence MUST point to its proof (link + fingerprint of what was read), and the proof is checked
  in code (the model's quote must exist in the fetched page; the quote itself is not kept). HIT needs positive evidence the event occurred after lock and by the deadline;
  MISS needs a final contradicting result or absence from a source where absence is meaningful;
  otherwise VOID. Absence of evidence elsewhere MUST NOT become MISS. Repeated copies of one report
  count as one source.
- Every evidence item stores its source, proof, gate results and model identity; the resolution
  stores how it was reached and its notes; the public page shows both.

Rationale: a referee is trusted for the question it fixed in advance and the evidence it shows,
not for the confidence of its answer.

### III. An Outage Is Never a Verdict

- A source that is unreachable, erroring or malformed yields no answer: retry on the next run.
  It MUST NOT void a claim.
- Only a primary source that answers but no longer has the entity (delisted coin, deleted
  fixture), confirmed in 3 separate runs, may make a claim VOID ("unresolvable").
- A failed existence check MUST NOT trigger a retried post. Unknown state means wait, not act.
- Failures MUST be visible: retryable errors back off, exhausted ones alert. Nothing is dropped
  silently.

Rationale: our downtime must never cost a user their verdict, and a guess is worse than a delay.

### IV. Speak Only When Spoken To

- The bot replies once per inbound user interaction, in the thread it was summoned in. It MUST NOT
  create standalone posts that mention a user. Own-feed posts (VI) are the only posts the bot makes
  without being summoned, and they never mention a user.
- Only the author of a prediction can put it on the record; a summon on someone else's post is
  rejected.
- Self-imposed rate caps MUST be enforced in code: 3 replies per author per hour and 300 per day,
  halting and alerting on breach.
- Opt-out (`STOP`) is honored until the author tags the bot again (owner decision 2026-09-30); the author's locked claims still resolve, to the page
  only.
- Mention processing uses a guarded lease: a worker that lost its lease MUST NOT cause side
  effects.

Rationale: the bot is a guest in other people's conversations. Restraint keeps it welcome and
keeps the account alive.

### V. IDs, Not Text

- No content is stored — not X post text, not quotes or snapshots of external sources; not in the
  database, not in logs. Only IDs, links, hashes and our own derived contract are kept.
- A cache of fetched pages from other sites, kept 10 minutes at most, in memory only and never for X, is not
  storage (owner 2026-12-07, spec 012): it saves fetching one page twice within one resolution.
- `x_user_id` is identity; a handle is a display cache refreshed from API responses.
- Official API only. No scraping, no bulk export, no training on or redistribution of X content.

Rationale: this removes deletion tracking, edit reconciliation and redistribution risk as an
entire class of problems, and it is what X's terms require.

### VI. Platform Policy Gates Live Behavior

- Live replies are gated by `REPLY_ALLOWLIST_USER_IDS` (`*` = anyone) and the self-imposed caps.
- Replies go only to people who mentioned the bot, in that thread, once per interaction. X allows
  mention-triggered replies without separate approval (owner check of X's developer forum, 2026-09-30);
  the account carries X's "Automated" label and names its operator in the bio. Anything unsolicited
  (keyword search, replying where not mentioned) is forbidden. One exception, part of the same interaction:
  the claim's final verdict is posted once as a reply in its thread, under the author's summon (owner
  decision 2026-10-04), through the same allowlist and caps; never to an author who sent STOP.
- Own-feed posts are allowed (owner decision 2026-10-05, spec 002): reposts and quote posts of a fixed
  owner-chosen pool, and owner-written originals. Also automated event posts (owner decision 2026-11-06, spec
  005): an upcoming scheduled event with a public outcome, found by a model with web search, accepted only when
  the code itself reads at least two independent pages that give the same event and date, and written from a
  fixed template — the model fills slots (event, date, place), never free text — and only when two or more
  bookmakers price it: their odds go on one line, as the `odds` reply writes them (owner 2026-12-26). The feed MUST NOT republish a verdict: it is told once,
  in the claim's thread, because a hit or a miss belongs to its author (owner decision 2026-10-07). One exception
  (owner decision 2026-11-06, `docs/decisions/008-x-growth.md`): a claim whose author has given the account
  permission — for now, an author on the owner's list in configuration, which holds the accounts the owner names — MAY be
  shown: its terms after the lock, its verdict after the deadline; a claim whose author is not on the list,
  neither. How others give permission is decided later. The deadline digest, which names a claim by slug and
  date and states no result, is not such a post (spec 002 US4). Such a post is text the owner approved, names the
  claim by its slug and never @mentions the author, and shows every call of that author in the period, not only
  the hits. One more form needs no approval (owner decision 2026-11-19): a plain repost of our own verdict reply for
  a listed author, at most one a day, chosen without regard to the outcome, never a verdict since corrected. They MUST be capped
  per day in code, MUST NOT contain @mentions, links or hashtags in text the bot adds — with one
  exception, the claim's own slug (`#ab12c`), which is an id, not a topic (owner decision 2026-10-06) —
  MUST NOT state a prediction of the bot's own, and default to dry-run (logged, not posted) until the owner switches
  posting on. No keyword search, no unsolicited replies: the pool is editorial, chosen by the owner.
- The feed MAY post counts drawn from the record — how many claims were recorded, came due, hit, missed
  or were void in a period — because a count with no claim named is not a verdict republished (owner
  decision 2026-10-09). It MUST NOT name, link or single out any claim whose result is in that count.
- For now, a claim that carries money is not excluded from own-feed posts: the author list above is the only
  claim-specific guard. This supersedes the 2026-10-09 rule that the account does not advertise a wager it is
  also judging (owner decision 2026-11-06: the account's growth comes first; revisited later).
- Replies carry no links, with one exception (owner decision 2026-10-19, spec 003): the reply to a
  `@vaticeno wager` command in a recorded claim's thread MAY carry one plain-text link to our own domain,
  once per claim, and only while the claim can be wagered. Text from a model or the web never carries a
  link, in any reply.
- A reply to an explicit `odds` command MAY give approximate bookmaker odds for the event the thread is about
  (owner decision 2026-11-19, `docs/decisions/009-odds-command.md`): the range of two or more bookmakers, none
  named, no link, the odds alone; a Hong Kong race on the Jockey Club's card gives each horse's one price from one
  source, as the weekly race post does (owner 2026-12-25). These are the market's prices, not a prediction of the bot's own; they never
  appear in a verdict or a wager page, nor in an own-feed post except the event post's odds line (two or more
  bookmakers, owner 2026-12-26). The weekly race post's odds (spec 005 FR-025) are unchanged.
- There are no topic exclusions, but content the bot republishes MUST comply with X's rules. X allows
  automated reposts and quote posts that are not bulk, aggressive or spammy (X's automation rules).
- Behavior that depends on X's answers (third-party recording) MUST be configuration, not code, and MUST
  default to the most conservative option. Verdict delivery is a reply in the thread (owner decision).

Rationale: the account is the product's only distribution channel. Losing it ends the experiment.

### VII. Boring by Design

- KISS over DRY; no abstraction before its third real use; explicit over clever.
- Deliberately absent until justified by measurement: frontend frameworks, user auth, payments,
  microservices. (Web search is allowed, for model resolution and for finding the events the feed announces,
  spec 005.)
- Redis, RabbitMQ, WebSocket, Kafka and a Kubernetes cluster are allowed without a measured trigger (owner
  2026-12-02; Kafka and the cluster 2026-12-08, `docs/decisions/011-capacity-and-scaling.md`): this is a pet
  project, and running that stack is a goal of its own. Each still does a real job in the product, has its own
  spec, and keeps the rules in `docs/decisions/003-redis-and-rabbitmq.md`: correctness stays in Postgres,
  delivery is at least once, the poll stays behind any push.
- One runtime, with one exception (owner decision 2026-10-09, `docs/decisions/001-second-runtime.md`): a
  second runtime is allowed for read-only operational services, for advisory components the pipeline can
  run without, and for a settlement worker that holds a signing key and does nothing else. The claim
  pipeline, the X client and anything that posts stay in TypeScript, and every post goes through the posting
  reservation and the daily caps, whatever the number of processes. The runtimes integrate only through a
  database table, the event log (every event originates in a Postgres table), or one bounded call whose
  caller treats any failure as no answer — never shared files, shared memory or imported code — and a failure
  on the second side never changes what the first one does. The second runtime may lock a claim row only with
  a bounded lock: no network call inside the transaction, `lock_timeout` 2 s, `statement_timeout` 5 s. Shared database access is never signing authority: a process that holds a key builds and
  checks what it signs itself.
- New dependencies require explicit approval and a stated reason, in either runtime.
- Every external boundary (X, LLM output, data sources, env, HTTP input) is validated with Zod.
  Every enum column carries a database CHECK constraint.

Rationale: a one-person proto survives on code it can read in one sitting.

## Operational Constraints

- All timestamps are UTC. A bare date means `23:59:59 UTC`, and replies say so.
- Secrets live only in environment variables and uncommitted state files. Anything pasted or
  exposed MUST be rotated before public launch.
- Logs are structured JSON with correlation IDs (e.g. `claim_id`); no bare `console.log`.
- Exactly one bot, one event publisher and one settlement worker per market run, each held by an advisory
  lock. Page replicas and queue consumers run no scheduled jobs.
- Every X and LLM call is cost-logged. Unmeasured prices stay labelled UNRECONCILED until measured.
  Above $0.30 per claim: stop and investigate.
- A fatal configuration or auth error stops the service; it MUST NOT crash-loop.

## Development Workflow & Quality Gates

- Staged rollout per INIT_SPEC §14: offline first, then read-only, then shadow resolution, then
  human review, then live. A stage starts only when the previous one is done.
- Tests go where bugs cost trust: gates, the resolver, the mention/posting lifecycle and parsing
  are exhaustive (including crash-window and lease-race cases). Elsewhere, ~55% coverage is a cap,
  not a floor.
- Specs and code move together: behavior, scope, stack or layout changes update the matching
  artifacts under `specs/` in the same change.
- Scope discipline: do what was asked, nothing more; anything beyond it is asked first.
- Commits are one line, `type(spec-task): description`, with no attribution trailers. Work lands
  through branches and pull requests, never directly on `main`.
- Provider-quirk code carries a `HACK(scope)` tag with a `REVISIT` condition.

## Governance

- This constitution supersedes other practice documents. `AGENTS.md` and `CLAUDE.md` hold working
  rules and MUST NOT contradict it.
- Amendments are made by pull request that states the change, the reason and the version bump,
  and updates dependent templates and guidance in the same change.
- Versioning: MAJOR for removing or redefining a principle, MINOR for a new principle or
  materially expanded guidance, PATCH for wording and clarification.
- Every plan passes the Constitution Check before design and again after it. A justified violation
  is recorded in the plan's Complexity Tracking table; an unjustified one blocks the work.

**Version**: 2.15.0 | **Ratified**: 2026-09-28 | **Last Amended**: 2026-12-26
