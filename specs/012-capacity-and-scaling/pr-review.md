# Own review of PR #42 (2026-12-15)

A high-effort review of the whole pull request: nine finders (line-by-line on the last commit, on Node and on
Python; removed behaviour; callers; contract evolution and import direction; reuse and cost; altitude and
conventions; deploy and chart), each candidate then checked by a verifier. About 30 candidates; three refuted (the
nonce going backwards, an unknown stake state crashing the read, the local seed dying mid-transaction). The owner
asked for everything found to be fixed (T1256s), the mention retry by "safe routes for now".

| Finding | Verdict | Fix |
|---|---|---|
| A never-sent reply put the mention back on the retry ladder; a claim or amend was routed again → "ALREADY RECORDED", the lock never restored, the draft expired | Confirmed, added by this PR | Retried only when routing redoes nothing (no claim, no queued quote, or the route undoes itself); otherwise it stays answered, the lock is withheld and `mention.reply_not_sent` alerts |
| The never-sent cleanup removed every reply-log entry of that author in the poll | Confirmed | Only the entry it added |
| The step isolation swallowed a database error the settle step re-raises: a failing pass looked healthy | Confirmed, made worse by T1256p | A database error fails the pass; test fails on the old code |
| A node timeout in the matched step raised an alert each time | Confirmed | Skipped, logged; the health pass alerts an outage |
| The backfill ran while the old bot ran; a worker crash before it ran new code first | Plausible | The deploy stops the bot, the feed timers and the workers first, and starts the workers on the new code |
| `npm ci` on the droplet downloads the Kafka client's native library | Plausible | An optional dependency, `--omit=optional` on the droplet |
| One RPC failure threw away the whole chain read | Plausible | Reads kept up to the failure; the rest first next pass |
| A worker waits silently for a lock a dead session holds | Plausible | Alerts once after ten minutes |
| The upgrade hook's backfill queued nothing; a moved droplet database never reaches Kafka | Plausible | `EVENT_BROKERS` in the hook; `events:replay --never-sent` |
| Pods that refresh X's login could not write its mirror | Confirmed | A memory folder, as the bot's |
| The statistics reader had no connect timeout or keepalive | Plausible | The same client settings as the settlement lock |
| One constant for written and read versions; no deploy order | Plausible | `READ_VERSIONS`; the two-deploy rule and new reader names in the contract |
| The type pattern rejected new namespaces; the two parsers differed on id and time forms; facts parity untested | Confirmed | `namespace.name` types; the same forms; shared outcomes and refused facts in the fixture |
| An unreadable repost task was not in the contract | Confirmed | Written down |
| The publisher's author list changed only on a restart | Confirmed | A config checksum rolls the pods |
| A busy Tron node read as a contract refusal | Plausible, older than this PR | Raised and retried; tagged SPECULATIVE |
| A test of the valid-token path was dropped | Confirmed | Restored |
| CI near its 10-minute limit; an export fetch could hang; status metrics bound on import; untagged quirks; stale plan paths | Confirmed | 20 minutes; a 60 s statement timeout; started in the lifespan; HACK tags; plan updated |

Left as they are: repeated queries in the chain step, the bot's memory write and the statistics counters (volumes
are small; the identity column explains the pre-select); the five-line metrics listener in three Python services
(separate packages that import nothing from each other); comments over 200 characters (the repo's existing rate).
