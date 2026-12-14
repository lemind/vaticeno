<!-- The author's own assessment, 2026-12-14, kept as written apart from the corrections in the note below. -->

> **Overruled or corrected since (ADR 016, tasks T1256f–T1256o)**
> - F4: a port check and a `pg_locks` check cannot detect a transaction pooler (this repository's PgBouncer runs in
>   transaction mode on 5432; advisory locks are re-entrant per backend). The fix is a declared `DATABASE_POOLER`
>   the worker refuses under `transaction`, plus reading the droplet's connection. F4 blocks the deploy as an unknown
>   on a money path.
> - F1 blocks the merge, not the deploy: it is test-only.
> - F3: decided as (a), a task reposts its own claim. G1 and action 4's "pending rows only for tasks" are rejected:
>   recording would depend on the feed's author list. Pending rows exist only where `EVENT_BROKERS` names the broker,
>   and each delivery leaves a permanent row.
> - F7: the client's documentation says a message whose handler throws is delivered again, and the handlers do not
>   swallow errors; it becomes a test (T1256k), not a suspected defect.
> - "70 Python tests" counts settle and stats only; status was not run.
> - Since fixed (2026-12-14): F1 (T1256h), F2 (T1256j; M5 now fails a test), F3 (T1256i), F4 (T1256f: production
>   uses the session pooler; T1256g: the worker refuses a transaction pooler), F6 (T1256l; M10 now fails a test),
>   F7 (T1256k, a test). The money-path review is `settlement-review.md`.

# Engineering quality assessment: Capacity and Scaling (spec 012)

Assessed 2026-12-14 at commit `11a1f69` (branch `capacity-build`, PR #42, main merged in). The feature diff is
182 files, +13,432/−622 lines: about 4,500 lines of production code in Node and Python, 3,268 lines of tests, and
the rest Helm, load tooling and docs.

**Caveat on independence.** The assessor is the agent that wrote most of this code. To offset that, every
conclusion below rests on something re-run or re-read today: the source, 14 mutations, a complexity scan, and a
test-order experiment. Earlier reports were treated as claims to check, not as evidence.

No source, test, configuration or document was changed. The mutations ran in a scratch copy made with
`git archive`, outside the repository.

---

## A. Executive summary

**Conclusion: Acceptable with conditions.**

- **Strong.**
  - The atomic event record: the event and the business change commit in one transaction, and the sequence comes
    from the claim's row lock.
  - Database constraints back the invariants: unique `(claim_id, seq)`, unique chain state per stake and type, a
    type CHECK, and one correction per claim.
  - Reader ledgers make a repeated delivery harmless. Each failure path that matters is tested, and 12 of 14
    mutations on critical lines were caught.
  - No new code exceeds the complexity threshold.
- **Weakest part.** The RabbitMQ task path. The task does not do what its name says: a "repost task" for claim A
  triggers the daily repost run, which picks its own claim. Retry and dead-letter machinery wraps a trigger, so
  the queue is justified only by the portfolio goal.
- **Most serious open risk.** The settlement worker now holds one long-lived connection with a session advisory
  lock in production. Whether production's connection string uses session mode has not been verified.
- **Confirmed defect.** One test depends on test order. The assessor introduced it earlier the same day (T1256d).
- **Approve for continued use?** Yes, once the two pre-deploy items in section I are done. The architecture is
  defensible for a portfolio project, and its production footprint is small: event rows and one lock.

---

## B. Findings

| ID | Severity | Area | Finding | Source evidence | Concrete failure scenario | Confidence | Recommended action | Verification |
|---|---|---|---|---|---|---|---|---|
| F1 | Medium | Tests | **Confirmed defect**: `test_version_2_from_nothing_equals_version_1...` depends on test order. It compares version 1 against version 2 rebuilt from *every* event in the database, and since T1256d all Python tests share one throwaway database that is not emptied after each test. | `stats/tests/test_rebuild.py` (fixture `owner`), root `conftest.py` (`scratch_db`, session scope), `settle/tests/test_worker.py` (`db` empties only before each test) | `pytest settle/tests/test_crash.py stats/tests/test_rebuild.py` fails with `assert 37 == 11` (reproduced). CI passes only because of the order its tests run in. | Confirmed | Empty the event tables in the rebuild fixture, or scope the comparison to the test's own claims | Run the pair above; run with `-p random-order` if available |
| F2 | Medium | Tests | The test "a second publisher ... publishes nothing while the first holds its lock" still passes with the lock check removed (mutation M5 survived). It counts sends, and the first loop simply wins the race. | `tests/integration/publisher.test.ts:287-314`; `src/events/publisher.ts:110` | A refactor that loses the advisory lock goes unnoticed: two publishers send everything twice. Readers' ledgers absorb the duplicates, so the effect is load, not corruption. | Confirmed (mutation) | Assert the second loop is *waiting*: `pg_locks` shows one holder, the second logs `events.publisher_waiting`, and its sink is never called over a longer window | Re-run M5 |
| F3 | Medium | Architecture | A RabbitMQ task is a trigger, not a task. `runTask` checks the task's claim, then calls `runVerdictRepost`, which selects the newest eligible verdict of any listed author. The claim reposted can differ from the task's claim. Every event also gets a RabbitMQ pending row that is marked `not_applicable` in almost all cases. | `src/content/repost-consumer.ts:199-222`; `src/content/verdict-run.ts:20-58`; `src/events/rabbit.ts:55-61, 111-115` | Task statistics such as "1,000 tasks, 100 reposted, 900 skipped" describe wake-ups, not reposts. A reader of the code expects task A to repost claim A. Retries and the dead-letter queue add operational surface for something a timer already does. | High (behaviour read in code; the load run's 100/900 split is consistent with it) | Either (a) make the task repost its own claim through the same reservation and caps, or (b) state plainly in the docs that it is a wake-up, and write RabbitMQ pending rows only for listed authors' verdicts | Integration test: two tasks for claims A and B; assert which claim was reposted |
| F4 | Medium | Operations / money path | In production, `settle/worker.py` now takes `pg_try_advisory_lock` on one connection held for the worker's life (`settle/lock.py`). A session lock is only meaningful on a session-mode connection. Production's `DATABASE_URL_SETTLE` mode was not verified. | `settle/lock.py:28-59`; `settle/worker.py` `main` (`hold_lock`, `ensure_held`); research R9 says "session pooler only" | Behind a transaction-mode pooler, the lock attaches to whichever server connection ran the statement. It can leak to other clients or be dropped silently, and `select 1` would still pass. Production runs one worker per network, so a double send needs a second worker as well. | Unknown → verify | Before deploy, read the host and port of `DATABASE_URL_SETTLE` on the droplet. Session mode (direct, or Supavisor 5432) is OK; port 6543 is not. Make the worker refuse a transaction-mode URL, as `assertSessionPooler` does in Node. | Inspect the env file; the worker logs `settle.lock_held` once |
| F5 | Low | Design | Event facts are validated with strict Zod schemas *inside* the business transaction. A value outside the schema rolls back the lock, verdict or correction itself. | `src/events/record.ts:23-51, 75` | An unexpected production value (for example, an author id outside `^[\w-]{1,64}$`) makes that claim's verdict fail on every run until fixed. | High-confidence risk, mitigated | Keep the atomicity, which is the point of the design. The deploy's `events-backfill` already runs every existing claim through the same schemas, and `set -e` stops the deploy before the restart. Add an alert keyed on the event-record failure, so it is not mistaken for a resolver bug. | Check the backfill output at deploy |
| F6 | Low | Concurrency | The re-check of existing chain events under the claim lock is never exercised (mutation M10 survived). | `settle/events.py:126-135` | Two workers on one stake would both decide an event is missing. The unique index `events_chain_state_unique` (0033) makes the second insert fail, so there is no duplicate, only a failed pass. | Confirmed (mutation); impact bounded by the index | Accept as is, or add a two-connection test | Re-run M10 |
| F7 | Low | Reliability | No Node test covers what happens when a reader's handler throws inside the Kafka consumer (whether the message is re-fetched or skipped). Reader tests call `readEvent` directly. | `src/events/kafka.ts:72-93`; `tests/integration/reader.test.ts` | If the client commits past a failed message, that reader loses the event until the next event on the same claim fills the gap from Postgres. The last event of a claim would be lost for that reader. | Unknown (library behaviour not verified) | One integration test: an effect that throws once, then assert the event is applied | New test against compose Kafka |
| F8 | Low | Evidence | The page benchmarks are weaker than they look (section H). | `specs/003-python-platform/capacity.md:50-73` | See section H. | Confirmed (by reading the method) | Repeat each run 3×, record whether the cache was warm, report p50/p99, keep the generator outside the measured CPU (T1256e) | |
| F9 | Low | Operations | In the chart only `web` declares resources, and only some workloads have probes. No memory limits exist. | `deploy/helm/vaticeno/templates/*` | The local memory numbers are unbounded peaks, not budgets, and nothing would stop a leaking worker in a real cluster. | Confirmed | Add requests and limits from the measured peaks if the chart is ever used beyond the laptop | `helm template` |
| F10 | Low | Maintainability | The reader protocol (advisory lock per claim, ledger check, gap fill, rejected-envelope handling) exists twice: Node `src/events/reader.ts` and Python `stats/consumer.py:175-235`. | Both files | A fix to one is easy to miss in the other. | Confirmed | Accept (the project prefers duplication to a cross-runtime abstraction), but link each to the other in a comment and keep matching tests | — |

Already fixed and re-verified today: production writing undelivered pending rows for brokers it doesn't run
(T1256d). `EVENT_BROKERS` gates them, with a test on each side, and mutation M14 confirms the tests notice.

---

## C. Quality attributes

| Attribute | Status | Evidence | Gaps |
|---|---|---|---|
| Functional correctness | Strong evidence | 239 unit and 364 integration tests, 70 Python tests; CI green on the merge commit; mutations M1, M8, M9 caught | Routes outside the feature not re-reviewed |
| Reliability | Partial | Kafka stopped for an hour with nothing lost; crash tests with real SIGKILL; real Kafka container restart | F7; RabbitMQ restart only simulated |
| Data integrity | Strong evidence | DB constraints (seq, chain-state uniqueness, type CHECK, one correction per claim); M1, M11 caught | — |
| Concurrency correctness | Partial | Row-lock sequence test, reader advisory lock, M2 and M3 caught | F2 and F6: two lock paths untested |
| Security | Partial | X token AES-256-GCM with AAD and a key id; WebSocket re-checks the session per message and requires an exact origin; metrics on a separate port | Dependency audit and Kubernetes access review done 2026-12-14 (`audit.md`): a critical `tar` at install time through the Kafka client; every Node pod loads every secret; no security context or NetworkPolicy |
| Financial integrity | Partial | Settlement change is semantically identical (M9 caught); worker lock tested (M12 caught); chain events never block payouts (own `try`) | F4 unverified in production; the settlement code itself not re-audited here |
| Performance | Partial | Measured, with method stated | F8; production capacity unmeasured |
| Maintainability | Partial | No new function above complexity 20 (repo-wide 13 flagged, 0 in new files); Python 1 new over 10 (`main`, 11) | 12 new functions over 50 lines (largest: `createVerdictExport` 111, `src/cache/redis.ts` 101); F10 |
| Modifiability | Partial | Change test (below): a new event type touches about 6 places; readers ignore unknown types | Not tried as a real change |
| Operability | Partial | Metrics, logs with event names, rebuild and replay commands, deploy gate by backfill | F4, F9; no alerting in the cluster |
| Test effectiveness | Partial | 12 of 14 mutations caught | F1, F2, F6, F7 |
| Deployment safety | Partial | Additive migrations; the deploy stops before restart on a backfill error; the shared-site Caddy fix is merged in | Not deployed yet; F4 |

**Change test (by inspection).** Adding event type `claim.amended` takes:
- the migration CHECK (`drizzle/0033_events.sql:34`);
- `src/db/schema.ts`;
- a Zod facts schema in `src/events/record.ts`;
- `contracts/events.md`;
- the call site;
- the backfill, if historical rows matter.

Existing readers stay correct without change: `stats/consumer.py:34-44` maps unknown types to no column, and the
invalidator only acts on two types. That's acceptable, and TypeScript enforces every place except the migration
and the doc.

---

## D. Architecture decisions

| Decision | Rationale | Best credible alternative | Trade-off | Assessment |
|---|---|---|---|---|
| Event row and pending row written in the business transaction (outbox) | No lost or phantom events; a late commit can't be skipped (research R2) | CDC from the WAL (Debezium) or logical replication | CDC needs replication slots and another service, too heavy for a 458 MB droplet. Polling a high-water mark skips late commits. | Well justified |
| Pending row per broker, not a cursor | One broker's outage holds back only its own deliveries | One cursor per broker over `pos` | A cursor skips late commits | Well justified |
| Kafka event log | Replayable, ordered per claim; rebuildable readers | Readers poll Postgres `events` directly by `pos` | Polling covers today's three readers with far less infrastructure; Kafka adds 444 MiB and a client library | Reasonable trade-off, justified by the portfolio goal, stated explicitly in spec 012 |
| RabbitMQ task queue | Retries with delays, a dead-letter queue, competing consumers | The existing daily timer, or a Postgres task table | Today it wraps a trigger (F3) | Overcomplicated for the job it does; acceptable only as a stated portfolio item |
| Per-reader ledger in the effect's transaction | A repeated delivery becomes a no-op | Idempotent effects alone | The ledger also gives the gap check | Well justified |
| Statistics projection with versioned rebuild | A new version is built beside the old and compared | Statistics computed by query | Real value only when statistics pages exist | Reasonable |
| Redis page cache and rate limit | Shared state across web copies | Per-process memory (the droplet's current mode) | Needed only with more than one web copy; the droplet runs without it | Reasonable, optional by config |
| WebSocket status | Live owner page | 30 s refresh (still the fallback) | Small code, tested auth | Reasonable |
| Kubernetes, Helm, HPA, KEDA (local only) | Show scaling and autoscaling | docker compose only | 4.3 GB; portfolio-only, kept off production | Justified only as a portfolio goal, which is explicit |
| Settlement lock held for life | One sender per network, whatever runs | A single systemd instance (production today) | Safe only with a session-mode connection (F4) | Well justified, verify F4 |

No distributed-monolith pattern was found. Each reader owns its own tables and ledger, and the only shared
contract is the envelope, with tests on both sides.

---

## E. Test quality and mutations

Every mutation ran in the scratch copy, against the test files named, with real Postgres, Kafka, RabbitMQ, Redis
and anvil.

| # | Mutation | Result | Caught by |
|---|---|---|---|
| M1 | Correction commits without its event | Killed | events.test "four events, seq 1–4" |
| M2 | Reader ledger check disabled | Killed | reader.test "acts on a duplicate once" |
| M3 | Reader gap fill skipped | Killed | reader.test "fills a gap from Postgres", "unreadable event first read" |
| M4 | Publisher marks sent before sending | Killed | crash.test (1,000 changes), publisher.test ×4 |
| M5 | Publisher runs without its lock | **Survived** | — (F2) |
| M6 | Repost: finished-task check removed | Killed | repost-consumer.test "acked on the next delivery, never dead" |
| M7 | Repost retry boundary off by one | Killed | "five failed deliveries: exactly one task_attempts row" |
| M8 | Invalidator drops no key | Killed | page-cache.test "dropped by the invalidator on a verdict" |
| M9 | Settlement ignores a human correction | Killed | published-verdict.test "a person's correction ... confirmed without a re-read" |
| M10 | Chain events: no re-check under the lock | **Survived** | — (F6; the DB index still guards it) |
| M11 | Chain events reuse a sequence number | Killed | test_events "a rerun writes nothing" |
| M12 | Settlement lock always granted | Killed | test_lock "only one holds the lock" |
| M13 | Statistics reader ledger check disabled | Killed | only by test_rebuild ("a replay changes nothing"). The reader's own `test_consumer.py` is pure unit and misses it. |
| M14 | Pending rows never written | Killed (timeout) | publisher tests wait forever |

| Critical invariant | What the tests prove | Missing scenario | Proposed test |
|---|---|---|---|
| Business change and event are atomic | A rollback leaves no event and no sequence (events.test) | — | — |
| Applied once per reader | Duplicate and gap handled (reader.test, test_rebuild, crash.test) | Handler throws inside the Kafka consumer (F7) | One throwing effect through compose Kafka |
| One publisher per broker | Nothing that survives M5 | F2 | Assert on `pg_locks` and waiting |
| One chain event per stake state | Rerun writes nothing; SIGKILL at random statements | Two concurrent writers (F6) | Two connections, one stake |
| No duplicate repost | Crash after posting, three consumers under the cap | Task claim ≠ reposted claim (F3) | Two tasks, assert which claim |

Stateful or property-based testing would pay off most on the claim lifecycle × correction × settlement hold. It is
not added here; the existing crash test is a hand-written random walk over stake states.

---

## F. Security and financial risk

| Risk | Asset | Scenario | Protection | Gap | Priority |
|---|---|---|---|---|---|
| Two settlement senders | Escrow funds | Second worker starts during a rollout | Session advisory lock held for life; exits when lost | F4 (pooler mode) | Before deploy |
| Event schema blocks verdicts | Verdict timeliness | New data shape fails Zod in the transaction | Backfill gate at deploy | F5 | Low |
| X token leak | X account | DB read by another role | AES-256-GCM, RLS on with no policies, key outside the DB | Key handling on the droplet not reviewed | Low |
| WebSocket hijack | Owner status data | Sibling site's page opens the socket | Exact `STATUS_ORIGIN` match, session per message, closes with 4401 | — | — |
| Post text stored | Policy (no post text) | Facts carry text | Strict schemas: ids and enums only; a test refuses an undeclared field | — | — |
| Duplicate X repost | Account standing | Redelivery after posting | Ledger, then the existing reservation and daily cap; test "crash after posting" | F3 semantics | Low |
| Dependency risk | Supply chain | 4 new runtime packages (Kafka, amqplib, redis, prom-client) | Pinned versions | No audit run | Not assessed |

---

## G. Simplification opportunities (best value for the effort first)

1. **Write RabbitMQ pending rows only for listed authors' verdicts.** That's a small change, and it removes about
   99% of the RabbitMQ bookkeeping rows with no guarantee lost.
2. **Make the repost task repost its own claim, or call it a wake-up.** This removes the semantic mismatch (F3)
   while keeping retries and the dead-letter queue meaningful.
3. **Merge the two lock helpers' liveness checks.** Node `runPublisher` and Python `ensure_held` use the same
   "select 1 on the lock connection" idea. Keeping them as one documented pattern with a shared test scenario
   costs less than one more abstraction.

A rewrite is not recommended. The bigger components (Kafka, Kubernetes) are only defensible as portfolio goals,
but they are isolated from production, and removing them would remove the feature's stated purpose.

---

## H. Missing evidence

- Production `DATABASE_URL_SETTLE` connection mode (F4); production data checked against the event schemas (only
  checked by the deploy's backfill).
- confluent-kafka-javascript's behaviour when `eachMessage` throws (F7).
- The benchmark method:
  - one 3-minute run per configuration, no repetitions;
  - Locust on the same laptop as the cluster;
  - cache state during page runs not recorded;
  - p95 only, about 1 s at 800 users, so the runs measure saturation;
  - the 16,000-claim run used a different data set and can't be compared with the ~200-claim runs.

  Supported: Node page serving is CPU-bound per process, and copies on one host give 1.35× from one to four.
  Not supported: scaling across machines, or production capacity.
- Not assessed: a full re-audit of the settlement code from earlier specs, and a human code review. Kubernetes
  access and the dependency audit were done later the same day (`audit.md`).

## I. Recommended next actions

**Before deploy**
1. Verify the droplet's `DATABASE_URL_SETTLE` uses session mode (F4).
2. Fix the test-order defect (F1). It's a regression from T1256d.

**Soon**

3. Make the publisher lock test assert on the lock itself (F2).
4. Decide F3: the task reposts its own claim, or it's documented as a wake-up; and write RabbitMQ pending rows only for tasks.
5. Add a test for a handler that throws inside the Kafka consumer (F7).

**Optional**

6. A two-connection chain-event test (F6).
7. Benchmark repetitions, cache state and the 1-CPU run (F8, T1256e).
8. Chart requests and limits (F9).
9. A human review of the event path and the settlement lock: about 600 lines in `record.ts`, `publisher.ts`,
   `reader.ts`, `settle/events.py` and `settle/lock.py`.
