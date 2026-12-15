# Capacity

Measured numbers only, each with its date and the machine (003 SC-003, FR-009). Nothing is estimated: a
number nobody measured is absent rather than guessed.

Two machines: the laptop, alone and as a local cluster (spec 012, from 2026-12-09), and the droplet, measured
for memory only. Spec 012 measures scaling in the cluster because the droplet cannot hold one; decision 011 was
matched to that design on 2026-12-07. A cluster number says what the design does with more copies sharing one
laptop (20 threads, Postgres beside them): not a result for several machines, and not what the droplet serves.

## How these were produced

```bash
# Public pages. Local targets only — load/guard.py refuses anything else (FR-008).
LOAD_SLUG=<slug> LOAD_AUTHOR=<x_user_id> .venv/bin/locust -f load/locustfile.py \
  --headless -H http://localhost:3000 -u 100 -r 50 -t 30s --only-summary

# The mention path, with a stubbed X and a stub model.
npm run load:burst
```

The page run needs a claim with a position row, or a quarter of the requests are 404s and the latency
figures flatter the service. The first run here made that mistake and was discarded.

## Laptop — 2026-10-13

12th Gen Intel i7-12700H, 20 threads, 38 GB RAM · Node v22.22.1 · PostgreSQL 16.15 in Docker on the same
machine · Fastify with `ENABLE_JOBS=false ENABLE_X=false`, database pool `max: 5`, `prepare: false`.

| What | Measured | Behaviour past the limit |
|---|---|---|
| Public pages, 50 concurrent | 164 req/s, p95 **12 ms** | — |
| Public pages, 100 concurrent | 319 req/s, p95 **20 ms** | — |
| Public pages, 200 concurrent | 431 req/s, p95 **290 ms** | throughput flat, latency rising: saturated |
| Public pages, 300 concurrent | 433 req/s, p95 **610 ms** | latency grows linearly with concurrency |
| **Serving ceiling** | **~430 req/s** | no errors at any level; zero failed requests throughout |
| Database connections under 300 concurrent | **5, never 6** | requests queue in the application; the database is never asked for a sixth |
| Recovery after load stops | **first request 4 ms** | no backlog, no restart, no manual step |
| Node RSS under 300 concurrent | **81 MB, flat** | unchanged across a 25-second run |
| Mention burst, 170 in one poll | **167 mentions/s** (1.017 s) | one reply each, none lost, none answered twice |
| Mention burst re-served | **0 extra replies** | a re-served mention is never answered again |
| One author flooding, 20 mentions | **3 replies** | the per-author cap holds; the rest are withheld, not dropped |

**The ceiling is the pool**, not the CPU or the database, so raising `max` is the first lever if page
traffic ever matters. It is 5 because the Supabase pooler is the real constraint (001 research R1).

**The mention path has about sixty times the headroom it needs** at today's volume: ten times the live
rate drains in a second, inside the one-minute poll window. Caps shape a flood, not throughput.

## Local cluster — 2026-12-09 (spec 012 SC-1203)

Same laptop (i7-12700H, 20 threads, 38 GB) · k3d 5.8.3, k3s 1.31.5, one node, Docker 29.6.2 · Node and Python
images from this branch · Postgres 17 at `max_connections` 60 (production's, read 2026-12-06) · PgBouncer in
transaction mode, pool 10 (UNRECONCILED: production's pool sizes not read yet) · X and the model are the stub;
nothing left the machine. Locust with 8 processes and 800 users, 3 minutes a run (`load/locustfile.py`).

| Run | Replicas | Pool per pod | req/s | p95 | Notes |
|---|---|---|---|---|---|
| Pages, ~200 claims | 1 | 5 | 899 | 1.3 s | no failures |
| Pages, ~200 claims | 2 | 5 | 1,093 | 1.1 s | no failures |
| Pages, ~200 claims | 4 | 5 | 1,217 | 1.0 s | no failures |
| Pages, ~200 claims, autoscaled | 1→4 | 5 | 1,163 | 1.2 s | HPA reached 3 replicas after ~45 s, 4 after ~60 s |
| Pages, 2,000 of ~16,000 claims | 4 | 5 | 449 | 4.9 s | each web pod near one core, Postgres ~1.1 cores |
| Pages, 2,000 of ~16,000 claims | 4 | 20 | 454 | 5.1 s | same as pool 5: **the pool is not the limit here** |
| Pages, same, PgBouncer pool 40 | 4 | 20 | 538 | 4.0 s | 10 failures in 97,160 |
| Event burst: 10,000 claims, 15,000 events | — | 5 | 195 events/s written | — | both brokers and the page-cache reader drained **20 s after the writes ended** (none was a repost task: RabbitMQ only marked them delivered); undelivered never above ~300; the reader scaled 1→6 in ~20 s |
| Repost tasks: 1,000 verdicts of listed authors (`seeds:judge`, 2026-12-10) | consumer 1→2→1 | 5 | 1,000 judged in 39 s | — | every task finished in 43 min, **none dead-lettered**; 100 reposted, 900 skipped after 5 tries as "reply not posted"; the last wave of 940 retries cleared on one consumer in ~50 s (~19 tasks/s) |
| Mention bursts: 5 × 100 at 50/s, 30 s apart | bot 1 | 5 | ~9 mentions/s per poll | — | **500 of 500 answered, once each**; 100–200 per one-minute poll |

One copy to four is 1.35 times the pages, not four: the copies share the laptop's CPU with Postgres and the load
generator. A run held to the droplet's one CPU is open (T1256e).

**Peak memory over the runs**: Kafka 444 MiB, Prometheus 512 MiB, Postgres 240 MiB, RabbitMQ 221 MiB, Redis 35
MiB.

**What limits pages here is CPU per Node process**, not the database pool: with a realistic table, four pods
each sit near the one core a Node process can use, and a pool of 20 changes nothing. Replicas raise throughput
sub-linearly on a single machine, which also runs the load generator. A 4→1 replica change answered 18 requests
502 at the instant the extra pods went away (first run, discarded for a saturated load generator). With the
web pods' 10-second `preStop` wait, the same 4→1 cut under 400 users answered **no 5xx in 85,978 requests**
(the run's only failures were author pages, 404 because the run named no authors).

**Repost tasks wait on the verdict replies, not on RabbitMQ**: the bot posts at most 20 verdict replies a run,
every 5 minutes, and at most **100 in any 24 hours** (fixed in code); past 100 each run raises a
`verdict.cap_reached` alert. A task retries through the four delays (30 s, 2 min, 10 min, 30 min) for its reply,
then is skipped, never dead-lettered. So in this run 100 verdicts were replied to and reposted within 23 minutes,
and the other 900 waited for a later day. The queue never held more than 1,000, and the consumer scaled to 2 for
the first wave only.

**Kafka down for an hour (SC-1202)**, 19:56–20:57: 100 claims written every ~53 s (16,450 events in all) while
Kafka was scaled to zero. RabbitMQ carried them throughout (its undelivered count never above 150), no write
failed, and Kafka's undelivered rows grew to 16,450 in Postgres. With Kafka back, the publisher delivered all of
them in **120 s**, and the page-cache reader had read every event after **161 s**: **0 rejected, 0 out of order**
per claim.

## Droplet budget, on the laptop — 2026-12-15 (spec 012 T1256e)

The page server held to what the droplet has, on the laptop: a systemd unit with `CPUQuota=100%` pinned to one
core (`taskset -c 2`), `MemoryMax=360M` (the bot's 112 MiB plus the 150 to 213 MB free there) and no swap. Jobs
are off (`ENABLE_JOBS=false`), so the unit serves pages only. More processes share one port through `node:cluster`
(a script outside the repo). Locust ran outside the unit, on other cores (4 processes, 60 s a level). The
database is the local Postgres with 200 seeded claims, about production's 149; production's is hosted, a
network hop away.

| Processes | CPU | 50 users | 200 users | 400 users | Peak memory |
|---|---|---|---|---|---|
| 1 | 1 core | 156 req/s, p95 48 ms | 265 req/s, p95 820 ms | 285 req/s, p95 1.7 s | 152 MiB |
| 2 | 1 core | 157 req/s, p95 48 ms | 282 req/s, p95 750 ms | 280 req/s, p95 1.7 s | 275 MiB |
| 4 | 1 core | **killed out of memory within 11 s**: four processes take 430 MiB idle | — | — | 360 MiB (the cap) |
| 4, with 700 MB (over budget) | 1 core | 152 req/s, p95 100 ms | 276 req/s, p95 760 ms | 278 req/s, p95 1.7 s | 556 MiB |
| 1 | 2 cores | 157 req/s, p95 47 ms | 293 req/s, p95 650 ms | 292 req/s, p95 1.5 s | 152 MiB |

No request failed in any run that stayed up. At 50 users the server keeps up (they ask about 156 times a second);
from 200 users it is saturated at **about 280 requests a second on one laptop core**, and the extra wait goes into
latency.

What it means: on one CPU, more Node processes add nothing but memory, and four do not fit; a second core gives a
single process 3%, since one Node process runs on one thread. The page server's ceiling is the speed of its one
core.

**Translated to the droplet (estimated, not measured)**: the same fixed CPU task (`cpu.js`: JSON, SHA-256, a
regex and an escape, 60,000 times) takes 189 to 217 ms on the laptop core and 514 to 613 ms on the droplet's
("DO-Regular", one CPU), at lowest priority, read 2026-12-15. The droplet's core is about **2.8 times slower**, so its page
ceiling is roughly **100 requests a second**, less what the bot's jobs and Caddy take from the same core.
UNRECONCILED until a load run on a copy of the droplet measures it; none runs against production (FR-008).

**On the droplet itself, one visitor (2026-12-15)**: 30 requests one after another from the server to its own
port, 0.2 s apart, so ordinary traffic rather than a load run. Median and slowest: a claim page **30 ms** (141 ms),
the front page **8 ms** (21 ms), health 11 ms (51 ms). The claim page's time is mostly round trips to the hosted
database. The bot then used 107 MiB (peak 120 MiB since the deploy); 150 MB was available of 458.

## A free cloud machine — 2026-12-15 (spec 012 T1256u)

Three Google Cloud e2-micro machines (free tier, us-central1, deleted after the run): the page server behind Caddy,
with production's settings for pages and jobs off; Postgres 16 on a second machine, one network hop away like the
hosted database; k6 on a third (`k6`, the locustfile's mix and pauses). The page server's unit held to the droplet's
budget: pinned with Caddy to one vCPU, `MemoryMax=360M`, no swap. 200 seeded claims, the same as the laptop run.

| Run | Requests a second | Median | p95 | Failed |
|---|---|---|---|---|
| One visitor, 30 requests 0.2 s apart | — | claim page 13 ms, front page 5 ms, health 6 ms | slowest claim page 517 ms | 0 |
| 20 visitors, 60 s | 64 (all they asked) | 10 ms | 21 ms | 0 |
| 50 visitors, 60 s | 90 | 19 ms | 1.7 s | 0 |
| 150 visitors, 60 s | **46** | 654 ms | 6.6 s | 0 |
| 50 visitors held 180 s | **38** | 1.3 s | 2.4 s | 0 |

Peak memory of the page server 201 MiB, inside the budget. The e2-micro bursts for about 30 seconds, then Google
caps it: during the 180-second run the machine showed 89% idle while requests queued for over a second. Its
sustained numbers measure that cap, not the code, and the droplet's core is not capped this way.

What it adds to the droplet estimate: the fixed CPU task took 343 to 349 ms on this core while bursting (595 ms on
a cold first run), against 514 to 613 ms on the droplet, so the droplet's core is about 1.6 times slower. If 90
requests a second is what one burst core serves with Caddy in front, the droplet serves about **55**; the laptop
run, without Caddy or a network hop, gave about 100. So the droplet's page ceiling is **between about 55 and 100
requests a second**, estimated, and the lower end is the likelier one, as it counts Caddy. Still UNRECONCILED until
a copy of the droplet itself is measured.

## The hosted database: Supabase free plan (owner, 2026-12-15)

Production's database is on Supabase's free plan, per the owner, and its published limits are: 500 MB of database
per project, shared CPU with 0.5 GB of memory, two active projects per account, and a project with too little
database activity for a week is paused (the bot polls every minute). The 60 connections read on 2026-12-06 match
it. At today's 14.5 MB the database is 3% of its cap; the history adds 1.6 MB a year at 2 claims a day, and 78 MB a
year at 100 claims a day.

## Droplet — memory measured, throughput not

458 MB RAM total, 212 MB available, plus a 1 GB swapfile · the bot's own peak is **149 MB** (systemd
`MemoryPeak`, read 2026-10-13, not under load).

| What | Status |
|---|---|
| Request rate and p95 on the droplet | **not measured** there; held to its budget on the laptop and translated by CPU speed: about 100 req/s, estimated (section above) |
| Peak RSS under synthetic load on the droplet | **not measured, on purpose**: no load run against production (FR-008) |
| Bot (`vaticeno`), systemd `MemoryPeak` | **148 MiB**, 126 MiB at the read (2026-10-25, minutes after a deploy restart, so the peak is its start-up; 147 MiB over two days of traffic on 2026-10-20) |
| Status service (`vaticeno-status`), systemd `MemoryPeak` | **56 MiB**, 53 at the read (also just restarted; 60 MiB peak on 2026-10-20) |
| Settlement worker (`vaticeno-settle`), systemd `MemoryPeak` | **72 MiB** over two days running (since 2026-10-23), 8 MiB at the read: it wakes, works and sleeps |
| Local verifier | **0 on the droplet**: it runs on Cloud Run (decision 005); the bot's client adds no measurable memory |
| Headroom with all three running (SC-008) | **196 MiB available** of 458; **about 108 MiB** if all three hit their peaks together (148 + 56 + 72 = 276 MiB, beside about 74 MiB the system holds), before the 1 GB swap, of which 124 MiB was in use |

Read 2026-10-25 from systemd on the droplet, one CPU. A load run there drives the live service, which posts
to X and spends money, so peaks come from real traffic rather than a burst (FR-008). The peaks are each
process's own and need not coincide; the sum is the worst case. Previous read: 2026-10-20, two processes,
about 128 MiB of worst-case headroom.

**Read 2026-12-11** (`free -m`, systemd `MemoryCurrent`/`MemoryPeak`, read only): **139 MB available** of 458,
**417 MB of the 1 GB swap in use**, swapping out under a burst. Since the last read the droplet also serves the
other site, and the settlement worker runs once per network. Peaks: bot 145 MiB; status 48 MiB; three settlement
workers 49, 51 and 55 MiB; Caddy 61 MiB; the other site 24 MiB; together about 384 MiB before the system's own.
The local cluster takes **4.3 GB** on the laptop (the k3d node, 3.0 GB of it in pods, 2026-12-11): none of its
readers or brokers fits here (spec 012).

## Claim history storage — 2026-12-14 (spec 012 T1256m)

Measured locally: a throwaway database, migrated, seeded with 20,000 claims and 92,000 events (three claim events
each, a correction on one in ten, three chain events on one stake for half of them), then `vacuum analyze` and
`pg_total_relation_size`, indexes and TOAST included. In the cluster, each event also leaves two delivery rows
(Kafka delivered, RabbitMQ `not_applicable`) and two reader ledger rows (`statistics:v1`, `page-cache:v1`). On
the droplet, with no broker named, it leaves none.

| Table | Rows | Bytes per row | Per event, droplet | Per event, cluster |
|---|---|---|---|---|
| `events` | 92,000 | **462** (a chain event's facts 233 B, a claim event's 96 B) | 462 | 462 |
| `event_deliveries` | 184,000 | **131** | — | 262 |
| `processed_events` | 184,000 | **241** | — | 482 |
| Total | | | **462 B** | **1,206 B** |

At the seed's 4.6 events a claim, that is about **2.1 kB a claim on the droplet** and **5.5 kB in the cluster**.
Production, read only on 2026-12-14 (owner's go-ahead): 149 claims since the first on 2026-09-30, about **2 a
day** (43 in the last 30 days, 9 in the last 7); the whole database is 14.5 MB, the claims table 0.3 MB. No
settlement row belongs to a claim without a deadline (0 of 207), as `settlement-review.md` F2 argued.

| Claims a day | Droplet, 1 year | Droplet, 3 years | Cluster, 1 year | Cluster, 3 years |
|---|---|---|---|---|
| 2 (production today) | 1.6 MB | 4.7 MB | 4.0 MB | 12 MB |
| 100 | 78 MB | 233 MB | 203 MB | 608 MB |
| 1,000 | 776 MB | 2.3 GB | 2.0 GB | 6.1 GB |

What it means: nothing deletes history rows (no task or job prunes them), so they grow with claims and nothing
else; at today's rate history is a rounding error next to the 14.5 MB database, and at 100 claims a day the droplet's history stays in the hundreds of MB for years. A backup grows by the same
amount, less after compression, since much of each row is repeated JSON keys (not measured). In the cluster, more
than half of the bytes are delivery and ledger rows: bookkeeping for delivery and for each reader's "applied
once", not history; pruning it is not planned. The hosted database's size limit is 500 MB on the free plan (section above).

## Still UNRECONCILED, and not by omission

Load runs stub X, the paid model and the price feed — that is what makes them safe to run (FR-008). So no
load run can answer a price or a billing category. These stay labelled until a billing experiment answers
them (INIT_SPEC §9):

- X read, post and repost prices, and which category a summoned reply bills under
- Model and search prices in `src/llm/prices.ts`
- ~~The share of resolutions that avoid a paid call (SC-006)~~: zero by design, the fast path is parked (spec SC-006)
