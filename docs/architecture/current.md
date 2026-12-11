# Architecture before spec 010 (as found in the code, 2026-12-05)

**Since then:** spec 012 added each claim's history and, in a local cluster only, the brokers that carry it:
see [section 6](#6-since-spec-012-claim-history-and-the-local-cluster).

**This is the baseline the review started from.** Diagrams 1, 2 and 5 still describe the code. The risks named
under Diagrams 3 and 4 are closed by spec 010, and the resulting rules are drawn in [target.md](target.md)
("As built"). What stays open is listed there under "Considered and not chosen", plus finding C1 in
[assessment.md](assessment.md): a correction after the verdict is on the chain, which spec 011 handles.

Read from the source at commit `cdcc939`, not from the specs. Where a spec says one thing and the code
another, the code is described and the gap is named. The assessment and the recurring-bug analysis are in
[assessment.md](assessment.md); the architecture this refactor moves to is in [target.md](target.md).

## 1. System context and containers

```mermaid
flowchart LR
  subgraph People
    author[Author on X]
    staker[Staker's wallet]
    owner[Owner]
  end
  subgraph Droplet["DigitalOcean droplet"]
    caddy[Caddy :443]
    bot["vaticeno.service<br/>Node: Fastify pages + node-cron<br/>(mentions, lock, expire, resolve,<br/>verdicts, reconcile, recheck)"]
    feed["vaticeno-content@*.timer<br/>Node: one feed job per run"]
    cli["npm run … CLIs<br/>(review, recheck, queue)"]
    status["vaticeno-status<br/>Python FastAPI, status_ro"]
    settle["vaticeno-settle@&lt;market&gt;<br/>Python worker, settle_rw<br/>one per market"]
    files[(".state/ backups of the bot memory<br/>.state/replay")]
  end
  pg[("Supabase Postgres<br/>claims · resolutions · evidences<br/>corrections · feed_posts · settlement_outbox …")]
  x[X API v2]
  gemini[Gemini]
  web[Web pages, PDFs]
  coinbase[Coinbase]
  chains[Base · Arbitrum One · Tron]
  verifier[Cloud Run verifier]

  author -- mentions/replies --> x
  x -- mentions poll, reads --> bot
  bot -- replies --> x
  feed -- reposts, own posts --> x
  bot & feed & cli --> pg
  bot & feed & cli <--> files
  bot --> gemini & web & coinbase & verifier
  feed --> gemini & web
  caddy --> bot & status
  status --> pg
  settle --> pg
  settle --> chains
  staker --> chains
  staker -- wager page --> caddy
  owner --> status & cli
```

**What it shows.** One Node codebase runs as three kinds of process: the long-running service (pages and
all claim jobs), a short-lived process per feed timer, and hand-run CLIs. Two Python processes read and
write the same database under narrow roles. Postgres is the authority for claims, verdicts, the feed and
settlement, and since spec 012 also for the bot's memory: the mention cursor, the answered-mention ids, the
per-author reply log, STOP-by-conversation and the rotating X OAuth 2.0 token (sealed with `X_TOKEN_KEY`). The
files in `.state/` are their rollback mirror, never read while the tables hold the memory.

**Risks.**
- The "answered once" record for mentions is a file, not a row. Its own header says it is a "POC stand-in
  … replaced by Postgres later" (`src/ingest/state.ts:5`). It is not in the same transaction as the claim it
  answers, and it is not part of the database backup.
- The token file is shared by the service, every feed-timer process and the CLIs. Each one refreshes the
  rotating token on its own, with no lock (`src/x/oauth.ts:139-156`).

## 2. Modules and dependencies

```mermaid
flowchart TB
  subgraph Entry["Entrypoints"]
    server[web/server.ts]
    sched[jobs/scheduler.ts]
    cliM[cli/*]
    contentJob[cli/content-job.ts]
  end
  subgraph Services
    bot["bot/<br/>mentions.ts (1311 lines: routing, reads,<br/>caps, sending, STOP, thread memory)<br/>verdicts.ts · wager.ts · odds.ts"]
    lifecycle["lifecycle/<br/>claims.ts (submit, amend, evaluate)<br/>lock.ts · expire.ts · reconcile.ts"]
    resolve["resolve/<br/>resolver · web-evidence · gates · decide<br/>recheck · settlement · manual"]
    content["content/<br/>pool, original, event, race,<br/>digest, record, verdict reposts"]
    webP["web/<br/>claim, author, home, wager pages"]
  end
  subgraph Core["Pure core"]
    contract["contract/<br/>schema · checks · render · slug<br/>x-profile (does X I/O)"]
    gates["resolve/gates · decide · trust"]
    templates[replies/templates]
    transitions[lifecycle/transitions]
  end
  subgraph Adapters
    db[db/ schema · client · costs]
    llm[llm/ client · instructions]
    xapi[x/ client · oauth]
    feeds[feeds/coinbase]
    state[ingest/state.ts]
  end
  server --> webP & sched
  sched --> bot & lifecycle & resolve
  cliM --> lifecycle & resolve & bot
  contentJob --> content
  bot --> lifecycle & resolve & state & xapi & llm & db
  lifecycle --> contract & llm & db & feeds
  resolve --> gates & llm & db & contract
  content --> bot & xapi & llm & db
  webP --> db & contract
  contract -. "x-profile.ts imports" .-> resolve
```

**What it shows.** The layering in `specs/001-stage0-contract-core/plan.md` ("pure core, I/O at the edges")
mostly holds. Services take `{ db, llm, … }` and `now` as arguments; only entrypoints call `getDb()`.

**Risks.**
- `bot/mentions.ts` holds most of the product in one 200-line `routeMention` plus 1100 lines of helpers. It
  decides what a post means, writes claims, buys X reads, enforces caps and STOP, sends replies and records
  threads. It is the most-fixed file in the repository (45 fix commits), `lifecycle/claims.ts` next (22).
- Five entry paths hand a post to the contract normalizer, and each one prepares the text itself (Diagram 3).
- Six paths post a reply on X, and each one carries its own copy of the gates: STOP, the allowlist, caps,
  thread memory and "may have landed" (Diagram 3).
- `contract/x-profile.ts` sits in the "pure" core but calls the X API and imports `resolve/fetch`. This is
  harmless today; it is noted for the record.

## 3. Runtime flows

```mermaid
sequenceDiagram
  autonumber
  participant X as X API
  participant M as mentions job (1/min)
  participant F as bot memory (Postgres)
  participant L as lifecycle/claims
  participant DB as Postgres
  participant LK as lock job (1/min)
  participant R as resolve job (hourly)
  participant V as verdicts job (5 min)
  participant S as settle worker
  M->>X: mentions since cursor (paid per post)
  M->>F: read cursor, answered ids, reply log, STOP
  M->>M: tagged? command? claim in thread? "this"?
  alt record (inline · parent · edited version)
    M->>L: submitClaim(text prepared here, posted)
    L->>DB: claim + author position + costs (one tx)
  else fix under the bot's answer
    M->>L: amendClaim(text = handles stripped)
  end
  M->>F: mark answered (before posting)
  M->>X: reply
  M->>DB: thread ids (best effort) / withhold lock if NotSent
  LK->>X: re-read post at lock_at
  alt unchanged
    LK->>DB: locked + settlement_outbox rows (one tx)
  else edited
    LK->>L: evaluateClaimText(raw post text)
    LK->>X: [AMENDED]/[EXPIRED] reply (no mark, no cap file)
  end
  R->>DB: confirm staked verdicts (second read)
  R->>DB: evidence (insert-only) → decide → resolution
  V->>DB: final resolutions, VOID only if human
  V->>DB: mark verdict_reply_at (before posting)
  V->>X: verdict reply, then any correction
  S->>DB: open rows → sign; pending rows → settle
  S->>DB: compare row outcome with resolutions.outcome
```

**What it shows.** Each step marks its work before an uncertain call, so a crash or a failed post never
sends twice (INIT_SPEC §6.7). The claim lifecycle is guarded twice: by the code's `where status = …`
updates and by the database triggers.

**Risks found on these paths** (each is verified in [assessment.md](assessment.md)):
- **The text the normalizer reads is prepared five ways.** New claims, the parent "this" path and edited
  versions use `forModel()`: X's reply prefix, our handle and t.co links are removed, and the handles the
  author typed are kept. A fix under the bot's answer uses `cleanBody()`, which strips **every** handle. An
  edit found at lock, and `claim:recheck`, pass the **raw** post: prefix, `@vaticeno` and t.co links
  included.
- **Every reply path re-implements the reply gates.** For example, `claim:recheck --post` posts with no
  STOP check, and lock replies count against no daily cap.
- **The settlement worker reads `resolutions` only.** A correction written after a verdict was confirmed
  does not stop a payout of the outcome the correction replaced.

## 4. Data architecture

```mermaid
erDiagram
  claims ||--o{ positions : "author + joiners (insert-only)"
  claims ||--o{ evidences : "one row per source per run (insert-only)"
  claims ||--o| resolutions : "one; final is frozen"
  claims ||--o| corrections : "one; never edits the resolution"
  claims ||--o{ settlement_outbox : "one per market"
  claims ||--o{ wager_replies : "one per kind"
  claims ||--o{ cost_events : "spend"
  resolutions }o--|| evidences : "deciding evidence (same claim)"
  feed_queue ||--o| feed_posts : "owner's post"
  claims {
    text status "trigger-guarded transitions"
    jsonb contract "frozen from lock (trigger)"
    timestamptz verdict_reply_at "marked before posting"
    text_array thread_tweet_ids "bot replies + fixes"
  }
  resolutions {
    text outcome
    text review_status "final | needs_human"
    text decided_by "evidence | arbiter | human"
  }
  corrections {
    text from_outcome
    text to_outcome
    timestamptz posted_at "marked before posting"
  }
  settlement_outbox {
    text state "open→pending|held→sent|failed|no_stake"
    text outcome "set by Node only"
  }
```

| Entity | Written by | Authority for the invariant |
|---|---|---|
| claims | `lifecycle/*` (Node service and CLIs) | triggers: status transitions, frozen contract, insert status |
| positions, evidences | lifecycle, resolver | triggers: insert-only |
| resolutions | resolver, `resolve:manual` | triggers: final frozen, deciding evidence on the same claim; checks: HIT/MISS names evidence, VOID names a reason |
| corrections | `verdict:recheck`, weekly recheck | check: the outcome changes; one per claim |
| settlement_outbox | Node: rows and outcome; worker: signature, state, tx | column grants to `settle_rw` |
| feed_posts | content jobs | checks and unique indexes: slots, never twice |
| mention cursor, answered ids, reply log, STOP-by-thread | `bot/mentions.ts` | **a JSON file**, atomic rename, one process |

**Risks.**
- **"The verdict" has no single definition.** It is a final resolution, unless a correction replaces it, and
  a VOID counts only once a person decided it. Each reader writes that rule again, differently:
  `bot/verdicts.ts` applies the VOID rule and no correction; the claim, author and wager pages apply the
  correction and no VOID rule; the home page, the Friday record and the status page apply neither; the
  settlement worker applies neither.
- "A VOID is never published unread" (008 FR-801) exists in two places in code (`resolver.ts:392`,
  `verdicts.ts:54`) and nowhere in the database, so any other writer of a final resolution can bypass it.

## 5. Critical state machines

```mermaid
stateDiagram-v2
  [*] --> parsing
  [*] --> draft
  [*] --> needs_info
  [*] --> rejected
  parsing --> draft
  parsing --> needs_info
  parsing --> rejected
  needs_info --> draft: fix (amendClaim)
  needs_info --> expired: 24 h (expire job)
  draft --> draft: fix / edit at lock (+1, max 2)
  draft --> locked: lock job, post unchanged
  draft --> expired: deadline before lock, edit fails, withheld reply
  locked --> resolving: resolver
  resolving --> resolving: wait / outage
  resolving --> resolved: final HIT/MISS
  resolving --> void: human VOID
  note right of resolving
    needs_human: a resolution row exists,
    claim stays resolving until resolve:manual
  end note
```

```mermaid
stateDiagram-v2
  direction LR
  [*] --> open: claim locks (Node, one tx)
  open --> pending: Node: final verdict, second read agrees
  open --> held: Node: second read disagrees
  pending --> sent: worker: settled on chain
  pending --> failed: worker: row ≠ verdict, or past timeout
  open --> no_stake: worker: nothing matched
```

**Who enforces what.** The claim machine is enforced by `claims_status_transition`, `claims_insert_status`
and `claims_contract_frozen` (`drizzle/0001_triggers.sql`), mirrored in `lifecycle/transitions.ts` and
checked pair by pair in `tests/integration/db.test.ts`. That part is solid. The outbox machine is enforced
by checks (`state='open'` ⇔ no outcome) and by column grants, and the worker refuses a row whose outcome
differs from the verdict it reads.

**Risks.** The verdict the worker re-reads is `resolutions.outcome`, not the corrected verdict, so the
worker's own safety check cannot see a correction (Diagram 3).

## 6. Since spec 012: claim history and the local cluster

Added 2026-12-11 from the code on branch `capacity-build`. Production runs only the first box's left half: the
bot and the settlement worker write `events` rows in the transaction that made the change, and nothing reads them
there. Everything from the publisher down runs in the local cluster (`deploy/k3d/`, `deploy/helm/`).

```mermaid
flowchart TB
  bot["bot (claims, verdicts)"] -- same transaction --> ev[("events + event_pending<br/>per broker")]
  settle["settlement worker<br/>(chain states, finalized)"] -- same transaction --> ev
  ev --> pub["publisher<br/>event_pending → event_deliveries"]
  pub --> kafka[["Kafka claim-events<br/>(keyed by claim, 30 days)"]]
  pub --> rabbit[["RabbitMQ vaticeno.tasks<br/>feed.post → delay.1..4 → dead"]]
  kafka --> inv["invalidator page-cache:vN<br/>drops Redis page keys"]
  kafka --> stats["statistics:vN<br/>stats_vN_author, stats_vN_daily"]
  kafka --> live["status page<br/>WebSocket 'changed'"]
  rabbit --> repost["repost consumer<br/>verdict reposts, retries"]
  web["web 1–4<br/>Redis cache, rate limit,<br/>/verdicts.csv"] --> redis[(Redis)]
  inv --> redis
```

**Rules that hold it together.**
- A fact is an `events` row first: a broker outage delays readers, never loses a fact. The publisher's pending
  rows are per broker, so one broker down holds back only its own deliveries.
- Every reader reads each event once, in claim order: a ledger row in `processed_events` in the same transaction
  as the reader's effect, a per-claim advisory lock, and a gap filled from Postgres before a later event
  (`src/events/reader.ts`, `stats/consumer.py`). A malformed envelope is ledgered as rejected, never guessed at.
- A reader's state is rebuildable: a new version (`page-cache:v2`, `statistics:v2`) reads Postgres and then the
  log from the start, under its own group and tables, and is switched to when equal.
- The verdict history download reads `published_verdicts` (ADR 013) through a cursor in one transaction, on a
  pool of its own, at the client's pace.

**Risks.** Production writes history that nothing reads, so a fault in what it writes shows only when a reader
first runs against it; the backfill and the envelope tests are the only check until then. The droplet has no
room for any of the readers (458 MB, measured 2026-12-11 with 417 MB of swap in use).

