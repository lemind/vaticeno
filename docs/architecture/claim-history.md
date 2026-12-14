# Claim history and the local cluster (spec 012)

Written 2026-12-11 from the code of spec 012. Production runs only the first box's left half: the
bot writes `events` rows in the transaction that made the change, the settlement worker in the one that records
what it read from the chain at a finalized block, and nothing reads them there. With no `EVENT_BROKERS` it
queues them for no broker, so nothing piles up. Everything from the publisher down runs in the local cluster (`deploy/k3d/`, `deploy/helm/`).

```mermaid
flowchart TB
  bot["bot (claims, verdicts)"] -- same transaction --> ev[("events + event_pending<br/>per broker")]
  settle["settlement worker<br/>(chain states, finalized)"] -- recording transaction --> ev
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
  rows are per broker, so one broker down holds back only its own deliveries. They are written only for the
  brokers in `EVENT_BROKERS`: a broker turned on later carries events from then on, and a reader gets the earlier
  ones from its rebuild over Postgres.
- Delivery is at least once; every reader applies each event once, in claim order: a ledger row in `processed_events` in the same transaction
  as the reader's effect, a per-claim advisory lock, and a gap filled from Postgres before a later event
  (`src/events/reader.ts`, `stats/consumer.py`). A malformed envelope is ledgered as rejected, never guessed at.
- A reader's state is rebuildable: a new version (`page-cache:v2`, `statistics:v2`) reads Postgres and then the
  log from the start, under its own group and tables, and is switched to when equal.
- The verdict history download reads `published_verdicts` (ADR 013) through a cursor in one transaction, on a
  pool of its own, at the client's pace.

**Risks.** Production writes history that nothing reads, so a fault in what it writes shows only when a reader
first runs against it; the backfill and the envelope tests are the only check until then. The droplet has no
room for any of the readers (458 MB, measured 2026-12-11 with 417 MB of swap in use).
