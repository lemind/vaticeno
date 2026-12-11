@AGENTS.md

<!-- SPECKIT START -->
**Constitution**: `.specify/memory/constitution.md` (v2.13.0) — principles every plan must pass.

**Active plan**: `specs/012-capacity-and-scaling/plan.md` — the full backend in a local cluster, measured under load
(decision 011). Before it: `specs/011-corrected-settlements/plan.md` — a verdict corrected inside the hold is voided on chain
(ADR 015). Before it: `specs/010-architecture-refactor/plan.md` — one authoritative place per rule (ADRs 012–014;
`docs/architecture/`). Before it: `specs/007-usdt-tron/plan.md` — USDT on Tron, a fourth real-money market (ADR 010). Before that:
`specs/006-odds-command/plan.md` — `@vaticeno odds` (ADR 009). Before that: `specs/004-evidence-gates/plan.md` (001's plan, research, data-model and contracts/ stay the reference for the claim pipeline).

**Active feature**: `specs/012-capacity-and-scaling/spec.md` — every fact recorded once and delivered to an event
log and a task queue; cache, live status page, images, a local cluster with autoscaling, and one table of load
numbers; production unchanged. Before it: `specs/011-corrected-settlements/spec.md` — a verdict corrected while its stakes are in the
72-hour hold is voided on chain by the referee; corrections carry the contract's reason code. Before it:
`specs/010-architecture-refactor/spec.md` — a structural refactor, no new features: one reading of a post for
every path into the model, one published verdict for every surface and settlement, one gate for every reply.
Before that: `specs/007-usdt-tron/spec.md` — stakes in Tether's USDT on Tron through TronLink, settled by the
same worker with the claim's one verdict; Nile end to end before mainnet. Before it: `specs/006-odds-command/spec.md`
— `@vaticeno odds` replies once with the range of two or more bookmakers' prices, none named, no link. Before that: `specs/004-evidence-gates/spec.md` — the gates decide on the right event: a page must
identify the event the contract names before it can count, one site speaks through its best page rather than
its first, absence is admitted only from endpoints recorded in code, and a judgement that contradicts its own
result never publishes. Written after three of the first twelve verdicts were wrong or unsettled.
Shipping now: `specs/003-python-platform/spec.md` — operations, capacity and cost, in four deploy
stages: Stage 1, the owner's status page over job state and build info, with the measured capacity table
replacing the UNRECONCILED numbers (live); Stage 2, the escrow contract, its settlement worker and the wager
page people reach with `@vaticeno wager`, testnet only (live); Stage 3, a local entailment verifier, in shadow
(live; going live parked); **Stage 4, real money — the goal**: contract v2 in native USDC on Base and Arbitrum
One, no fee at launch, gated on a testnet run and the incident policy; no legal opinion or outside review
awaited (owner, 2026-10-29; FR-031h, `docs/decisions/006-real-money.md`).
The service layer is Python, allowed by constitution VII since 2026-10-09
(`docs/decisions/001-second-runtime.md`).
Shipped before it: `specs/002-content-feed/spec.md` — the account's own feed: weighted pool reposts, the
owner's queue of own posts; caps and "never twice" in the database, behind
`ENABLE_FEED`/`FEED_DRY_RUN`. And `specs/001-stage0-contract-core/spec.md` — Stage 0, offline: contracts for any
topic, checks CLI over fixtures, NEEDS INFO case A, resolver (crypto deterministic, everything else
model-decided) proven on seeded claims, public pages. Where INIT_SPEC (v1.1.1) is narrower
(deterministic-only, crypto + one league), the constitution and this spec win.
<!-- SPECKIT END -->

## Non-negotiables (from INIT_SPEC — read the section before changing the area)

- **Lock is the trust primitive**: contract fields never change after `lock_at` (§4, §6.6).
- **Checkable by construction** (constitution II): any topic, but every contract names criterion, deadline, source and how "no" is shown. Evidence from several sources must pass code gates; one resolution per claim (agree / LLM arbiter / human review flag). No evidence = VOID, never MISS.
- **Outage ≠ verdict**: source down → retry next run, no void, no `undecided_count` bump (§6.7).
- **One reply per inbound interaction**; never a standalone `@mention` post (§6.1, §6.5).
- **A mention is answered once** (§6.1): the cursor and answered ids live in Postgres (`ingest_state`,
  `replied_mentions`; spec 012), `.state/ingest.json` kept as their rollback mirror,
  a claim is unique per source post in Postgres, one job run at a time under an advisory lock. INIT_SPEC's
  `worker_token` lease table was never built; keep this list true to the code.
- **Never retry a post after a failed existence check** — that is how duplicates happen (§6.7).
- **No post text stored**, IDs only (§6.9). `x_user_id` is identity; handle is a display cache (§3).
- **Replies only where mentioned** (constitution VI): one reply per mention, in that thread; no unsolicited replies. The final verdict is posted once in the claim's thread (constitution VI 2.3.0).
- **Own-feed posts** (constitution VI 2.5.0, spec 002): only from `src/content/` — pool reposts and quote posts, owner-written originals. The feed never republishes a verdict: a verdict is told once, in the claim's thread, because a hit or a miss belongs to its author (owner decision 2026-10-07) — except for authors on the owner's list, whose verdict reply may be reposted, one a day (constitution VI 2.10.0). Capped per day in code, dry-run by default, and text the bot adds carries no @mentions, links or prediction of its own; the only hashtag allowed is the claim's own slug.
- **Infer, never interrogate** (owner decisions 2026-10-04/05): the bot fills in what follows from the
  post, the thread or a public schedule and shows it in the reply, where the author can fix it in 15
  minutes. The platform is X; a date is computed from TODAY ("next month", "in a week"); an event with a
  known schedule IS a deadline ("the next US presidential election" → 2028-11-07). If a date could be
  written into the suggested example, it must be recorded instead. NEEDS INFO is only for what is
  genuinely absent: no measurable outcome, no datable event, or a name the thread never settles. What sits
  above a post on X is not its ancestry: before refusing for missing context, the whole conversation is
  read once, including replies beside the post (owner decision 2026-10-07, `thread_read` spend), and a quote
  post is read with the post it quotes (2026-11-19).
- All timestamps UTC; bare date = `23:59:59 UTC` (§8).

## Conventions

**Commit messages**: one line, `feat|fix|chore|docs(001-T001): <short desc>` — task ID is spec number + task; a commit covering several tasks names the range, `feat(001-T009-024): …`. Omit the task ref when there is no associated task. Never commit without explicit user request.

**Versions**: one version per pull request (owner 2026-11-21): the first deploy of a pull request raises the version
in `package.json` (a feature the minor, fixes only the patch), and every later deploy while it is open keeps it. The
front page shows the version and the commit; `deploy/deploy.sh` refuses a version with no `## <version> ` heading in
`CHANGELOG.md`.

**Changelog**: one entry per pull request, in plain words, dated (owner 2026-11-19). The changes that matter get a
line each; small fixes share one "Smaller fixes: …" line. While the pull request is open, its entry is edited in place
under the same version, never a new entry; the entry is finished
when the pull request is ready to merge.

**Task IDs**: from spec 003 on, a task ID carries its spec number — 003 uses `T301`–`T399`, 004 will use `T401`–`T499`, so an ID is unique on its own. Specs 001 and 002 keep the numbers they shipped with (`T001`–`T125` and `T001`–`T056`), which repeat across the two; that is why the commit ref always names the spec. Inserted work takes a letter (`T326a`), never a renumber.

**PR descriptions**: plain human language, no code identifiers, file paths, line numbers, or test/finding counts. Describe what changed for a person reading it, not what changed in the diff.

**Code comments**: max ~200 chars per comment. State what/why in one line; point to the spec section (`INIT_SPEC §6.7`) or decision doc (`docs/decisions/0NN-*.md`) for rationale — never restate it inline.

**Hack tagging**: code justified by a specific provider/environment quirk (X API, Coinbase, Supabase, Gemini) rather than general correctness must be tagged right above it:

```
// HACK(<scope>): <OBSERVED w/ citation, or SPECULATIVE — say which>. See <doc path>.
// REVISIT: <condition that should trigger re-checking or deleting this>.
```

Before changing a provider or model, `grep -rn "HACK(" src/` and re-validate every hit. Do not keep untagged speculative defensive code as "cheap insurance".

**Unverified numbers stay labelled**: prices, rate limits and API behavior not yet measured (e.g. the §9 summoned-reply rate) are marked UNRECONCILED until measured. A documented number is not a verified one.

**Tests**: ~55% repo-wide coverage is the MVP target and a cap, not a floor — default to NOT adding a test. The exceptions are the gates, the resolver and the mention/posting lifecycle — keep those exhaustive, because the §12 acceptance criteria (60 seeded claims at 100%, crash-window and lease-race tests, 100-example fixture corpus) are the product's proof it can referee.

**Fixtures**: commit the cases (corpus, seeds with expected answers), never recorded model/search/fetch answers — `fixtures/replay/` is gitignored and regenerated with `LLM_MODE=record` (research R5). Tests use stub models, not recordings.
