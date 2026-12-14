# 016 — How a feature is judged beyond green tests

**Date**: 2026-12-14 · **Decided by**: the owner, after four review rounds on spec 012 (a fifth, on the money path, followed) · **Status**: accepted ·
**Relates to**: spec 012 (`specs/012-capacity-and-scaling/`, its `quality-review.md` and tasks T1256f–T1256o),
ADR 011

## What triggered it

Spec 012 was planned, built and tested by an LLM coding agent: about 4,500 lines of production code and 3,300 of
tests. Every success criterion passed and CI was green. The owner then asked: how do we know it is good, and not
just code that happens to pass its own tests? Many implementations would have met the same criteria. Passing tests
say the code does what its author checked, and here the author of the code and of the tests was the same agent.

## The decision

A feature is judged in layers. Each layer answers a question that the ones before it cannot.

| Layer | Question it answers | What it cannot answer |
|---|---|---|
| 1. Pass/fail targets written before the code (spec success criteria) | Does it do what was promised? | Whether it was built well |
| 2. Failure injection: real SIGKILL at random points, a broker container stopped and started, an hour-long outage | Does it survive the failures it was designed for? | Failures nobody thought of |
| 3. Mutation testing: break one critical line at a time in a scratch copy and run its tests | Can the tests fail at all? A test that passes with the code broken proves nothing. | Lines nobody chose to break |
| 4. Complexity scan with the existing linters (cyclomatic complexity, function length), compared with the rest of the repository | Is the new code harder to read than the old? | Whether the design is right |
| 5. Change test: count what a realistic change touches (a new event type) | Is it easy to modify? | Changes not imagined |
| 6. Outside review by a reviewer who did not write the code, given only the code and a prompt | What the author is blind to | Blind spots both reviewers share (an LLM reviewing an LLM) |
| 7. Precise claims: say what each measurement shows and what it does not | Is the evidence honestly presented? | — |

Rules that come with it:

- **Money paths get their own independent review.** A fresh agent gets only the code, with none of the author's
  reasoning and none of the earlier reports.
- **A finding is classified before it is acted on**: confirmed defect, high-confidence risk, design concern,
  unknown, or preference. The first two block a deploy, and only on code that reaches production. So does an
  unknown on a money path: an assumption that decides whether funds can move twice is checked before the deploy,
  not after.
- **The author's own assessment is labelled as such.** It must rest on things re-run, not on earlier claims.
- **Outside reviews are weighed, not obeyed.** Each point is checked against the code, then accepted, reworded or
  rejected with a reason.

## What the rounds found on spec 012

| Round | Reviewer | Found | Outcome |
|---|---|---|---|
| 2026-12-11 | The author, `/code-review high` (diff review from several angles, then a verify pass) | 10 bugs: an export shutdown race, a download that showed a corrected verdict with the original decision's time, stall handling, docs | All fixed (T1256b) |
| 2026-12-13 (fixed 12-14) | Outside LLM, given a summary of 12 decisions | Production would write delivery rows for brokers it never runs, a queue growing forever. The scaling claim ("more machines") overstated a one-laptop result. Settlement tests ran on the developer's database. | Fixed (T1256d): `EVENT_BROKERS`, a throwaway test database, precise wording |
| 2026-12-14 | The author, a structured assessment (`quality-review.md`): mutations, complexity, change test, re-read code | 12 of 14 mutations caught. One test passed with the publisher lock removed. The test-database fix made earlier that day had made one test depend on test order. A repost "task" reposts whichever verdict the daily run picks, not its own claim. The settlement lock's production connection mode was unverified. | Plan T1256f–T1256o |
| 2026-12-14 | Outside LLM, reviewing that assessment | Raised the settlement connection to a blocker, with a startup check. Preferred making the repost task do its own claim. Showed from the Kafka client's documentation that a throwing handler is retried. Asked for an independent money-path review and a storage-growth estimate. | Adopted, as below |
| 2026-12-14 | A fresh agent given only the settlement worker and the escrow contracts (T1256n, `settlement-review.md`) | No way to send money twice: the contract guards it. A dropped transaction leaves a nonce gap that stalls every later send until a restart, so a corrected verdict's void can miss its hold; one bad outbox row stops a network's whole pass | Fixed the same day (T1256p), each with a test that fails on the old code; one finding was wrong on EVM, three not fixed with reasons |

Decisions on the findings:

- **The settlement lock is never trusted to a transaction pooler.** That cannot be detected from inside a
  connection: a pooler can keep routing a worker to the backend that holds the lock, and a second worker routed
  there gets the same lock too, since advisory locks are re-entrant per backend. So:
  - The connection mode is declared, as the Node side already does (`DATABASE_POOLER`), and the worker refuses to
    start under `transaction`. A port number is not evidence: this repository's own PgBouncer runs in transaction
    mode on 5432.
  - The deploy waits until the droplet's connection is read (host and port, never the password) and is direct or
    a session pooler.
  - Each pass also checks in `pg_locks` that its session holds the lock. This only catches a session that moved to
    another backend. It is a backstop, not detection.
- **A repost task reposts its own claim**, under the same checks and caps as the daily run, or is skipped with a
  reason. A queue's retries and dead letters must describe the work the message names.
- **Tests own their data.** A test either inserts what it compares, or starts from empty inside its own rolled-back
  transaction.
- **A test that guards a lock asserts on the lock** (`pg_locks`, a paused holder), not on a count that a lucky
  schedule can satisfy.
- **The Kafka handler finding becomes a test instead of a fix.** The client re-delivers a message whose handler
  throws, and our handlers do not swallow errors; one integration test pins it.
- **Rejected:** writing RabbitMQ delivery rows only for repost tasks. It would make recording an event depend on the
  feed's author list. The cost is kept and counted (T1256m): where RabbitMQ runs, each event leaves one permanent
  `not_applicable` delivery row for it. On the droplet, which names no broker, there are none.

## Alternatives considered

- **Tests and coverage alone.** Coverage measures lines run, not whether a broken line is noticed. Mutation M5 shows
  the gap: a lock test covered the lock line and still passed with it removed.
- **Human review only.** It is the strongest single check, but no second engineer works on this project. Outside
  LLM reviews are the available substitute, and their limit (shared blind spots) is stated where they are used.
- **A full architecture method (ATAM) workshop.** It needs stakeholders and days. Its useful parts are kept:
  quality-attribute scenarios, trade-offs, and named risks and non-risks.
- **Property-based testing everywhere.** Valuable for the claim, correction and settlement state machines, and
  listed there as an opportunity. It is not added as a blanket rule, so a framework is never added just to look
  thorough.

## Accepted limitations

- Every reviewer so far is an LLM, and two of the five rounds were the author reviewing itself. The fresh-agent money-path
  review narrowed this; a human review would close it.
- The mutations were chosen by the author of the code. A high kill rate is evidence about those 14 lines, not a
  score for the system.
- Performance evidence comes from one laptop, with one run per configuration. It shows relative behaviour, not
  production capacity.
