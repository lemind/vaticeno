# Vaticeno

An X bot that puts predictions **on the record** and checks them automatically on the deadline.

```
@vaticeno BTC above $150,000 by 2026-12-31
  → RECORDED · #slug + the exact statement it will judge (fix it within 15 min: reply with @vaticeno)
  → after the deadline: HIT / MISS / VOID as a reply in the same thread
```

**Live at [vaticeno.n30sk.cc](https://vaticeno.n30sk.cc)** — the front page says whether it is running and
what version, linked to [CHANGELOG.md](CHANGELOG.md) as of the running commit; `/status` is the owner's page,
behind a password. On X: [@vaticeno](https://x.com/vaticeno).

## Status

**Live on X (testing):** tag the bot under your prediction (or put it in the mention): it records it and
answers once in the thread; reply under its answer with @vaticeno to fix it within 15 min. After the deadline the verdict
(HIT / MISS / VOID) is posted as a reply in the same thread, with the result it was decided on — the
closing price, or the score in one line. A VOID waits for a person to check it first. Ask it something in that thread and it answers.
Spec and tasks: [spec](specs/001-stage0-contract-core/spec.md),
[tasks](specs/001-stage0-contract-core/tasks.md). How it runs: one service with seven timed jobs (mentions
and lock every minute, expire every 10 min, resolve hourly, verdicts and their corrections every 5 min,
reconcile every other hour, a Monday recheck of the last week's verdicts), and six feed jobs on systemd
timers of their own, so the feed keeps going when the bot is down ([docs/server.md](docs/server.md)).
A follower-count prediction is decided by reading the account's count from X at the deadline.

**Own feed (specs 002 and 005):** [spec 002](specs/002-content-feed/spec.md),
[spec 005](specs/005-x-growth/spec.md), [tasks](specs/005-x-growth/tasks.md), [rules](docs/content-rules.md).
Live on the server. Once a day it reposts the most-liked announcement of an upcoming event people bet on, found by one X
search over that weekday's group of event accounts, then the next group, until one has an event. Every day the queue leaves free, it posts an event of its own, with a
poster, once two sites confirm it. Every weekend's biggest Hong Kong race goes out on Friday (Saturday if
Friday found none): the race, day and course, the five shortest prices and a range for the rest, on a poster. Friday: the
week's record in counts. The owner can queue own posts on a date. Once a day it reposts one fresh verdict reply
of an author on the owner's list, hits and misses alike; anyone else's verdict is told once, in their own thread. `ENABLE_FEED` switches it on;
`FEED_DRY_RUN=true` (the default) records the picks and posts nothing.

**Wagers in real money (spec 003, Stages 2 and 4):** [spec](specs/003-python-platform/spec.md),
[tasks](specs/003-python-platform/tasks.md), [settlement policy](docs/settlement-policy.md),
[decision 006](docs/decisions/006-real-money.md). Two people stake equal amounts on opposite sides of any
recorded prediction with a deadline, and the verdict pays the winner through a public escrow contract. Reply
`wager` to the bot's post under a prediction and it answers once with the claim's wager page, where your own
wallet makes or takes an offer; offers close 24 hours before the deadline. No fee. Four markets, each its own
contract and offers:

| Market | Escrow |
|---|---|
| USDC on Base | [0xac59…d0fb](https://basescan.org/address/0xac594644f4523cf0a6a1b2b03ce43698ebb6d0fb) |
| USDC on Arbitrum One | [0xE6ef…bA06](https://arbiscan.io/address/0xE6efA2B40a1b22455FC047A15238E1df2a47bA06) |
| USDT (USDT0) on Arbitrum One | [0x0F74…0091](https://arbiscan.io/address/0x0F740cFab0F4Bf6A50aA6DA7a8223cDc55560091) |
| VTS on Base Sepolia (testnet, worth nothing) | the Stage 2 contract |

A verdict corrected while its stakes are in their 72-hour hold is voided on the chain: both sides get their stake
back ([ADR 015](docs/decisions/015-referee-voids-corrected-verdicts.md)). After the hold the chain's outcome is final.
The first real-money wager settled MISS and paid out on 2026-11-06, from the first Base contract
([0x9E95…62E6](https://basescan.org/address/0x9E95688b38b49a816284Dce2a4a58a4bCb2962E6)), which now only runs
down. A claim locked before its market was switched on has no settlement row there and can't be wagered.

**A local verifier, in shadow (spec 003, Stage 3):** a small entailment model we trained and published,
[Leminds/deberta-v3-xsmall-nli-oanc](https://huggingface.co/Leminds/deberta-v3-xsmall-nli-oanc), reads the
pages behind every web-judged verdict and records what it would have concluded, beside the real verdict. It
decides nothing. A person confirms outcomes with `review:confirm`, and the status page counts them toward
the go-live bar (1,000 confirmed events, none wrong). Going live is parked: every paid call happens before
the model may look, so it would save nothing (spec SC-006). It runs as a private Cloud Run service
([decision 005](docs/decisions/005-verifier-on-cloud-run.md)), behind `VERIFIER_MODE=shadow`.

| Done | Next |
|---|---|
| X: mentions → one reply each; fixes by replying under the bot's answer with the bot tagged; STOP; help; verdict replies carrying the result; questions answered from the conversation, or from the web when nothing in the thread can settle them | |
| Predictions → contracts by AI, checked in code; price + date = daily close; unclear ones get a checked example | |
| Sports: the event and its competitor must exist (web search), competition filled in, a match or fight names both sides, recordable until the start | |
| Database: lock and verdict rules enforced by Postgres, locally and on Supabase | Backups: scripts in `deploy/`, not installed (owner's call) |
| Verdicts after the deadline: Coinbase daily close, the account's follower count from X, or AI reading web pages behind code gates; human review; a per-claim spending ceiling with an alert | |
| Own feed (specs 002, 005), live: one event repost a day found by search, own event posts with their bookmaker odds and a poster every free day an event is priced (nearly all sport: only topics bookmakers price, drawn by weight), the weekend's Hong Kong race with its odds on Fridays, the Friday record, one verdict reply of a listed author reposted a day, the owner's dated queue; caps and "never twice" enforced by Postgres; run by systemd timers | |
| Site visits counted with Cloudflare Web Analytics, cookie-free (spec 005) | |
| Claim and author pages, public on [vaticeno.n30sk.cc](https://vaticeno.n30sk.cc) at `/claim/<slug>` (old `/c/` links forward) | |
| Testnet wagers (spec 003): escrow contract on Base Sepolia, source verified; the worker that signs and settles; `wager` on X → one link per claim → a page where your own wallet offers, accepts, pays out or refunds; a browser wager settled and paid out (2026-10-26) | |
| **Real money (Stage 4)**: contract v2, no fee, in USDC on Base and Arbitrum One and USDT0 on Arbitrum One, sources verified; one worker per market; testnet runs on both networks first; the first real wager paid out (2026-11-06) | Parked: wallet links (one X account, one wallet). **USDT on Tron** ([spec 007](specs/007-usdt-tron/spec.md)): built and proven on Nile, merged switched off (`ENABLE_TRON`), paused before mainnet (2026-11-21); minimum 5 USDT; next, a contract version where users pay every fee, the verdict included (T715–T716) |
| Verdicts decide on the right event (spec 004): a page must name the event the contract does before it counts, a site speaks through its best page rather than its first, silence proves nothing, and no verdict contradicts its own evidence | |
| Reports in PDF are read (spec 009): a PDF is judged like a page, and when the contract's own source page has no answer, up to two reports it links on the same site are read too; fetches go only to public addresses | |
| A verdict that was wrong is corrected (spec 004): the original is never edited, the correction is a separate record posted once in the claim's thread on its own; the Monday recheck writes one when today's rules decide a HIT or MISS differently; a match nobody can place in time is refused rather than recorded | |
| Local verifier (spec 003): our own model, published on Hugging Face, reads each web verdict's pages in shadow and records what it would conclude; person-confirmed outcomes counted on the status page | Parked: going live saves no paid call |
| `odds` on X (spec 006), live: the range of up to three bookmakers per outcome, fractional with decimals beside it, nothing else; a race's five favourites and a range for the rest; an event already under way gets "It's live now — I don't give in-play odds."; an answer counts when a web search stands behind it and two bookmakers price it, or for a Hong Kong race on the Jockey Club's card, one source; twice no search gets "Couldn't check the bookmakers just now"; a card with no fight named gets its main event; each lookup's prices logged | Cost per reply measured after a week (T609a) |
| Capacity and scaling (spec 012): each claim's history in Postgres, also in production; in a local cluster, Kafka, RabbitMQ and Redis, autoscaling and measured numbers, the status page live, statistics rebuilt from the history; the verdict history as one download | Production stays on the droplet: moving it onto the cluster's design is not planned |
| Error tracking, logs and alerts (Sentry, production only); an email when a scheduled job fails, with the reason, and a warning when one finds nothing to do; tests on every pull request | |

## Commands (on X)

| You post | The bot |
|---|---|
| `@vaticeno <prediction with a date>` | RECORDED · #slug, or NOT RECORDED with what's missing and an example |
| `@vaticeno` as a reply to your own post | records that post |
| a bare pick under a match or fight post (`Van win 😎`) | recorded as that event's prediction; the post above names the other side and the date |
| a reply under the bot's answer | a fix (within 15 min of RECORDED; anytime within 24 h of NOT RECORDED) |
| `@vaticeno help` | the list of actions |
| `@vaticeno odds` (or `Spivac odds`: the word anywhere in a short post) under a post about a match, a fight card or a race | the bookmakers' range, up to three of them, and nothing else, e.g. `City 6:5 (2.20) · Arsenal 2:1–9:4 (3.00–3.25)`; a race's five favourites and a range for the rest; no in-play odds |
| a question, anywhere it is tagged | an answer — see below |
| `@vaticeno quote` | a sourced quote from Wikiquote about bets, luck, risk, sport, bitcoin |
| `@vaticeno selfpromo` (or promote, show off, flex, brag, who are you…) | a motto + a joke |
| `@vaticeno STOP` | stops replying to you until you tag it again |
| `@vaticeno ping` | `pong` |
| `@vaticeno wager`, replying to the bot's post under a prediction | once per claim: a link to its wager page (USDC or USDT, real money); otherwise why not |

Bare commands and typos (`quote`, `qoute 2`) are matched instantly, with no AI call. A command word inside
a longer post (`This is my project. @vaticeno selfpromo`) sends it to the AI first, which reads the thread
and decides whether it is the command or a prediction. Anything else unclear
("quote me something nice", "so?" under a quote, a question) is read by the AI.

**Questions get answered.** If what you wrote is not a prediction — or it is one the bot could not record,
or a reply under one it has already judged — it works out what you wanted and answers in the thread. It
reads the conversation around your post first (ten posts, its own replies included, and the prediction's
own statement and verdict when there is one); it reads ten older posts if the answer looks further up; and
a question the conversation or the prediction answers is answered from them; one about the world (odds, what
an event is, where and when, who won) is looked up on the web and answered from that. Asked again under its
answer, it reads further up and looks it up regardless (owner, 2026-11-11). One reply, no links, never a pick
of its own, and it says it could not confirm something rather than inventing it.

**Tagged means answered** (owner, 2026-12-04): a post whose author typed `@vaticeno` gets one reply in its thread.
The handles X puts in front of a reply are not a tag. The bot's own posts, reposts and Grok's posts get none.

## Run locally

Requires Node 22.9+, Docker, and an X developer app for the bot ([docs/poc-x-setup.md](docs/poc-x-setup.md)).

```bash
npm install
cp .env.example .env      # fill in X tokens; DATABASE_URL already points at local Docker
docker compose up -d      # local Postgres on port 5433
npm run db:migrate
npm test && npm run test:integration
```

The bot itself: `npm run poc:whoami` (prints the bot's user ID for `.env`), then run the server with `ENABLE_JOBS=true ENABLE_X=true`.
Only one copy may run at a time — two would double-reply and break each other's login token.
Reply caps (`.env`): per author per hour (default 3; the live bot runs with 10) and 300 per day. Logs never
contain post text. `ANSWER_MODEL` (`.env`) is the model that writes replies to people — a fuller one than
the lite model that parses predictions; everything else stays on the lite model.

## Scripts

| Script | Purpose |
|---|---|
| `npm run poc:poll` | old proof-of-concept poller (ping only); do not run next to the service |
| `npm run poc:parse -- "<text>"` | see how a mention is parsed, offline |
| `npm run poc:whoami` / `poc:auth` | bot user ID / one-time browser login for posting |
| `npm run dev` | public pages on `PORT` (default 3000): `/claim/<slug>`, `/claim/<slug>/wager`, `/u/<x_user_id>`, `/healthz` |
| `npm run db:migrate` | apply database migrations (uses `DATABASE_URL`) |
| `npm run content:tick -- pool\|original\|record\|event\|race\|verdict` | run one feed job by hand (`content:job` is what the timers run) |
| `npm run content:queue -- add "…" [--on YYYY-MM-DD] [--source https://… --checked YYYY-MM-DD]` / `list` / `remove <id>` | the owner's queue of own posts, optionally on a date (spec 005) |
| `npm run content:topic [-- --last <id>]` | draw an event topic: by weight (sport first), in season, never the last |
| `npm run growth:week [-- --quotes N]` | the Friday review from the database: claims, active and first-time authors, posts by kind (free) |
| `npm run verdict:recheck -- [--slug X] [--rejudge] [--correct "why"]` | re-decide past verdicts from stored evidence (free; `--rejudge` reads the pages again, paid); `--correct` writes the correction, which then posts itself |
| `npm run verdict:recheck -- --slug X --outcome hit\|miss --correct "why" --deciding-evidence <id>` | decide a standing verdict by hand, naming the stored row it rests on |
| `npm run verdict:recheck -- --slug X --post` | post a correction already written, without waiting for the verdicts job |
| `npm run review:confirm -- --list` | shadow claims the verifier would have finalised and nobody has checked |
| `npm run review:confirm -- --slug X --outcome hit\|miss\|void --event "…"` | confirm one's real outcome and name its event, for the go-live count |
| `npm run db:generate` / `db:studio` | new migration from schema changes / browse tables |
| `npm test` / `test:integration` | unit tests / database tests (needs Docker Postgres) |
| `npm run test:coverage` / `typecheck` | coverage report (~55% is a cap, not a goal) / type check |

Stage 0 commands (`corpus`, `seeds:*`, `claim:*`, `jobs:tick`, `review:list`, `resolve:manual`) are
listed in [contracts/cli.md](specs/001-stage0-contract-core/contracts/cli.md).

## Deploy (VPS)

```bash
deploy/deploy.sh root@HOST                    # every update: sync, install, restart every unit
```

Each pull request has one version in `package.json` (a feature raises the minor, fixes only the patch) and one
dated [CHANGELOG.md](CHANGELOG.md) entry; deploys while it is open keep both. The script refuses uncommitted or
unpushed code and a version with no changelog entry. Where this machine's traffic goes out through the server itself, direct SSH to it
loops: run the script with an `ssh` on `PATH` that goes through the open tunnel
(`-o "ProxyCommand=nc -X 5 -x 127.0.0.1:1080 127.0.0.1 22"`).

What the server runs, where its secrets live and how to move it to another one: [docs/server.md](docs/server.md).

Runs as systemd service `vaticeno` (`src/web/server.ts` with `ENABLE_JOBS=true ENABLE_X=true`). Logs:
`journalctl -u vaticeno -f` on the server. Sentry (errors, logs, alerts) reports only from production:
`SENTRY_DSN` and `NODE_ENV=production` in the server's `.env`. Production database: Supabase (Frankfurt, free
plan), connection string in the gitignored `.env.production`; apply migrations there with
`npx tsx --env-file=.env.production src/cli/db-migrate.ts` before deploying code that needs them.
Claim pages are public through Caddy: `https://vaticeno.n30sk.cc/claim/<slug>` and its `/wager` page, which
needs `ESCROW_ADDRESS` and `STAKE_TOKEN_ADDRESS` in the server's `.env`, or, from Stage 4, `WAGER_NETWORKS`
naming every market (`?network=<market>` picks one: `8453`, `42161`, `42161-usdt`, `84532`). Tron's markets
(spec 007) are refused unless `ENABLE_TRON=true`, off while Tron is paused. With `CF_ANALYTICS_TOKEN` set,
every public page carries Cloudflare Web Analytics' cookie-free beacon and a line saying so (spec 005); the
numbers are on the owner's Cloudflare dashboard, filtered by host, and nothing is stored on the server.

The settlement worker is a separate service, `vaticeno-settle`, with its own system user. Its env file and
the oracle key live in `/etc/vaticeno-settle/` (owner `vaticeno-settle`, mode 600), copied by hand and
never synced; it connects as `settle_rw`, whose password is set by hand like `status_ro`'s. Unit:
[deploy/vaticeno-settle.service](deploy/vaticeno-settle.service). Stage 4 runs one more per market,
[deploy/vaticeno-settle@.service](deploy/vaticeno-settle@.service) as `vaticeno-settle@<market>` (`8453`,
`42161`, `42161-usdt`), each with its own env file and oracle key under `/etc/vaticeno-settle/<market>/`; each
registers its own `settle-<market>` heartbeat. `deploy/network-on.sh` switches a market on in three steps.

The local verifier is not on the droplet: it is the private Cloud Run service `vaticeno-verifier`
(us-central1, scales to zero, one instance taking one request at a time; the bot reads pages one after
another and leaves it alone for 10 minutes after a timeout). `PROJECT=<id> verifier/serve/deploy.sh` builds the
image and deploys it; its key lives in Secret Manager. The bot calls it as the `vaticeno-bot` service
account, whose JSON key sits in `/opt/vaticeno/.state/`, and needs `VERIFIER_MODE`, `VERIFIER_URL`,
`VERIFIER_KEY` and `VERIFIER_SA_KEY_FILE` in the server's `.env`. `VERIFIER_MODE=off` stops it with a restart.

### Hosting and capacity

One DigitalOcean droplet (one CPU, 458 MB RAM, 1 GB swap), shared with another site, with Caddy in front,
which gets the certificate itself: `vaticeno.n30sk.cc` is the front page, `/status` the owner's. Six processes
share it: the bot, the status page and four settlement workers, one per market. On 2026-12-15 the bot used 107
MiB (120 at its peak since the deploy), with 150 MB available and swap in use. The verifier runs elsewhere. The
database is Supabase's free plan: 500 MB, of which 14.5 MB was used on 2026-12-15.

Its page ceiling is **estimated at 55 to 100 requests a second**, the lower end likelier; past it requests queue
rather than fail. One visitor gets a claim page in 30 ms. The estimate is the page server held to the droplet's
CPU and memory, about 280 a second on a laptop core and 90 on a free Google Cloud machine behind Caddy, scaled by
how much slower the droplet's CPU is. The CPU is the limit, then memory: a second page-server process adds
nothing on one CPU, and four do not fit. The droplet itself is **not measured**, because a load run there drives
the live bot ([capacity.md](specs/003-python-platform/capacity.md)).

### Status page

One screen answering "is it running" and "where are we": the build, every job with its own staleness
window, claim and verdict counts, spend against the per-claim ceiling, the own feed's day, verdicts the
weekly recheck found wrong and nobody has corrected, the verifier's shadow count, and the hand-edited plan in `docs/progress.md` with
its age. Read-only, and behind one password (spec 003) — at `/status`, or over a tunnel:

```bash
ssh -L 3001:127.0.0.1:3001 root@HOST   # then http://localhost:3001 — and /status.json for a script
```

Runs as systemd service `vaticeno-status` (`uvicorn status.app:app`, Python, its own virtualenv on the
server). It connects as `status_ro`, a database role with SELECT and nothing else, whose password is set
by hand once — see [deploy/status-role.md](deploy/status-role.md). Locally:

```bash
python3 -m venv .venv && .venv/bin/pip install '.[status,dev]'
DATABASE_URL_RO=postgres://status_ro:dev@localhost:5433/vaticeno \
  .venv/bin/uvicorn status.app:app --port 3001
.venv/bin/pytest status load && .venv/bin/ruff check .
```

### Load runs

Measured numbers live in [capacity.md](specs/003-python-platform/capacity.md), each with its date and the
machine it came from. Runs drive **localhost only**: `load/guard.py` refuses a remote target, a real X or
model credential in the environment, a production database string, or a paid model mode — a load run
against the live bot would post to X and spend money. The droplet estimate also used throwaway free Google
Cloud machines held to the droplet's limits (2026-12-15), deleted after the run.

```bash
RATE_LIMIT_PER_MINUTE=1000000 npm run dev   # the service under test, jobs and X off, no 429s
npm run load:burst              # ten times the live mention rate, one reply each

LOAD_SLUG=<slug> LOAD_AUTHOR=<x_user_id> .venv/bin/locust -f load/locustfile.py \
  --headless -H http://localhost:3000 -u 100 -r 50 -t 30s --only-summary
```

The page run needs a claim that exists **and** a position row for the author, or a quarter of the
requests are 404s and the latency numbers come out flattering.

### Local cluster (spec 012)

The whole service on one machine, built from images, with every broker, a dashboard and autoscaling: how far it
scales is measured there, never on the droplet, which cannot hold it (4.3 GB for the cluster against the
droplet's 458 MB). X and the model are a local stub; nothing leaves the machine.

```bash
K3D_PORT=8088 deploy/k3d/up.sh   # cluster, images, brokers, monitoring, the chart, 200 seeded claims
deploy/k3d/down.sh               # remove it
```

Pages at `http://localhost:8088`, the status page at `http://status.localhost:8088`, Grafana at
`http://grafana.localhost:8088`. The steps, the load runs and the statistics rebuild are in the
[quickstart](specs/012-capacity-and-scaling/quickstart.md); the numbers in
[capacity.md](specs/003-python-platform/capacity.md). The whole verdict history downloads as one file at
`/verdicts.csv`, here and in production.

**Measured there** (2026-12-09 to 12-11, one laptop; [capacity.md](specs/003-python-platform/capacity.md)):

- Pages: about 900 requests a second on one web copy, 1,200 on four copies sharing the laptop (1.35 times, not
  four); the limit is CPU, not the database pool. Scaling down from four copies to one dropped no request.
- Mentions: 500 of 500 answered, once each. Events: 15,000 written at 195 a second, all read 20 s later.
- Kafka down for an hour: nothing lost; it caught up in about 3 minutes.
- Crash tests: publisher, settlement worker and the Kafka container killed mid-run; every event delivered at least once
  and applied once, in order.
- Statistics rebuilt from the history equal the live ones row for row; 100,000 verdicts download with memory
  flat.
- The cluster needs 4.3 GB; the droplet has about 150 MB free.

**How the work was judged** ([ADR 016](docs/decisions/016-judging-the-work.md)): pass/fail targets before the code,
real crashes, 14 deliberate breakages of critical lines (all caught by the tests after the fixes), a complexity
scan, and five review rounds, the last an independent read of the settlement worker
([findings and fixes](specs/012-capacity-and-scaling/settlement-review.md)). A later
[audit](specs/012-capacity-and-scaling/audit.md) checked the new packages and the cluster's permissions.

## Layout

```
src/
  web/server.ts  the service entry point: pages + scheduler
  jobs/       scheduler (mentions, lock, expire, resolve, verdicts, reconcile, recheck) and the job lock
  content/    the own feed: event reposts, event posts and posters, the queue, the Friday record, verdict reposts
  bot/        X intake: mentions → route → one reply; X post reader
  lifecycle/  record, fix, lock, expire a claim
  contract/   contract schema, checks, statement template, slugs (pure)
  resolve/    verdicts: price feed, web evidence, gates, decision rules
  llm/        Gemini client, instructions (llm/instructions/), replay store, prices
  replies/    reply texts
  feeds/      Coinbase
  db/         tables, connection, cost records
  web/        claim, author and wager pages; wallet.js, the one browser script; the verdict history download
  events/     each claim's history: recorded with the change, published to Kafka and RabbitMQ, read once per reader
  cache/      Redis page cache and the per-visitor rate limit
  wager/      when a claim can be wagered: one rule for the bot and the page
  x/          X API client and login
  cli/        command-line entry points
  commands/ ingest/ poc/   the first proof-of-concept bot (not run)
drizzle/      SQL migrations (tables, triggers, row-level security)
status/       the owner's status page (Python, FastAPI), live over a WebSocket where there is a log
stats/        statistics from the claim history (Python): a reader per version, and its rebuild
load/         load-test harness, local targets only
contracts/    the escrows (Solidity, Foundry): v1 on the testnet, v2 for real money, also built for Tron; tests, deploy scripts
settle/       the settlement worker (Python): signs open authorizations, settles stakes; EVM and Tron adapters
verifier/     the local verifier (Python): eval and training (offline), serve (the Cloud Run service)
tests/        database tests against real Postgres
deploy/       systemd units and feed timers, Caddyfile, server setup, deploy and move scripts;
              docker/ (images), helm/ (the charts), k3d/ (the local cluster)
specs/        what we build and why (spec, plan, tasks)
docs/architecture/  how the system works, why fixed bugs came back, and the one home each shared rule has (spec 010);
                    claim history and the local cluster (spec 012)
```

Code follows a light "pure core, I/O at the edges" structure — see
[plan.md → Architecture](specs/001-stage0-contract-core/plan.md#architecture).

## Stack

Node 22 · TypeScript (strict) · Zod · PostgreSQL (Supabase) + Drizzle · Gemini · Sentry · X API v2.
Fastify (server-rendered pages; one browser script, for the wallet) · node-cron (jobs in the same process;
the feed's on systemd timers).
Python 3.12 · FastAPI + Jinja2 (the status page) · ONNX Runtime on Cloud Run (the verifier; trained
with PyTorch and Transformers on Colab). Solidity + Foundry on Base and Arbitrum One, Tron's solc and tronpy for Tron (the escrows,
[settlement policy](docs/settlement-policy.md)). In the local cluster only (spec 012): Kafka (each claim's
history, read by the page cache, the statistics and the status page's WebSocket), RabbitMQ (repost tasks with
retries), Redis (page cache, rate limit), k3d, Helm, KEDA, Prometheus and Grafana.
Production runs none of them: it writes each claim's history to Postgres and nothing reads it there yet
([decision 003](docs/decisions/003-redis-and-rabbitmq.md), [decision 011](docs/decisions/011-capacity-and-scaling.md)).
CI runs oxlint and Prettier beside the tests.
