# Structure review: spec 012 (outside, 2026-12-15)

An outside reviewer read PR #42's new source paths for module boundaries, dependency direction, reuse and how hard
the code is to change. Not a security audit, no benchmark, no tests run. Verdict: the architecture is sound, no
rewrite; three findings worth fixing, three small ones. The owner asked for all six to be fixed (T1256r).

| # | Finding | Checked in code | Fix |
|---|---|---|---|
| F1 | Readers accept any `schemaVersion >= 1`: a version-2 event would be counted by version-1 rules | Yes: `envelope.ts` and `stats/consumer.py` both took `>= 1` | Version 1 only, a newer one rejected and kept for a rebuild; unknown types read and skipped (contracts/events.md); shared cases `fixtures/events/envelopes.json`, run by `src/events/envelope.test.ts` and `stats/tests/test_contract.py`; both fail with the old rule |
| F2 | The page-cache delete ran inside the reader's Postgres transaction, under the claim's lock | Yes, though bounded: the delete gives up after 250 ms and never throws | `ReaderEffects`: `inTransaction` with the ledger row, `afterCommit` for anything outside Postgres, once per applied event, the gap included; a lost delete costs the key's 30 s, as a failed one did |
| F3 | The rebuild imported the live consumer's module | Yes (the rebuild never needed a consumer running) | `stats/projection.py` (rules), `stats/reader.py` (reader step), `stats/kafka.py` (log), `stats/consumer.py` (runtime only) |
| F4 | `src/web/metrics.ts` imported by the reader, two CLIs and the repost consumer | Yes | Moved to `src/observability/metrics.ts` |
| F5 | `recordEvent` read `EVENT_BROKERS` from the environment on its own | Yes, with its own parsing beside the config's | Brokers are an argument (default: this process's), parsed by the config's schema; threading them through every caller was left out, as the reviewer advised |
| F6 | `runVerdictRepost(deps, now, claimId?)`: two use cases behind one optional argument; dynamic keys in the eligibility check | Yes | `runDailyVerdictRepost` and `runClaimVerdictRepost` over one `repostVerdict`; the conditions a typed list, the first failed one named by a SQL `case` |

Why our own reviews missed F1 and F4: every pass asked what input breaks the code today, and every event is version
1; the contract said nothing about newer versions, and the review agents checked the code against it. No pass
looked at import direction.
