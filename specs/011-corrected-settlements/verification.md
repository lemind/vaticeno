# Verification: spec 011

Run on 2026-12-05, after the code review fixes, on the local machine: Docker Postgres 16 with migrations through `0032`, anvil and forge-built
Escrow v1 and v2. Stub models; no paid call, no live chain, no production database.

| Command | Result |
|---|---|
| `npm run typecheck` | exit 0 |
| `npm test` | 227 tests, 227 pass |
| `npm run test:integration` | 289 tests, 289 pass (+7: database rules 2, hourly check 2, rules write code 2, VOID by hand, second read) |
| `.venv/bin/pytest -q settle status` | 66 passed (+13 worker tests through `run_once`) |
| `.venv/bin/ruff check .` | all checks passed |
| `npm run format:check` | all matched files use Prettier code style |

## The invariant, case by case (worker tests on a local chain)

| Case | Result |
|---|---|
| HIT corrected to MISS inside the hold (v1 and v2) | voided, both refunded, ledger `sent` with one transaction, a later `payout()` reverts |
| MISS corrected to HIT; a person's correction to VOID | voided, with codes 1 and 3 |
| a `Settled` stake under a `failed` outbox row | voided |
| a correction with no code | nothing sent, one alert; after the hold paid on the original outcome, one alert |
| our void still in flight inside the hold | nothing sent |
| a void the contract refuses inside the hold | `last_error` and one `void_failed` alert with the hold's end |
| one claim's chain read fails | the other claims are voided and paid as usual |
| a void dropped by the node | sent again; ledger keeps both transactions |
| a void still pending when the hold ends | ledger `late`, one alert, the chain's outcome paid (a pending void can only revert) |
| a stake already paid, then corrected | nothing sent, one alert |
| a correction after the hold | no void; paid on the original outcome |
| a database error in the void step | payouts of other claims still go out |

## Database

`0032` applies on a fresh database. The view keeps `security_invoker` and its grants. The worker tests run as
`settle_rw`, so they exercise the role's grants and policies on both new tables. A correction written before
0032 can still be marked as posted. A code, once set, cannot change.

## Not verified here

- **Tron.** No Nile run yet (T1127), and Tron's `send_void` has no unit test of its own. Required before Tron goes
  live; Tron is paused.
- **Two networks at once, and a replaced contract** (T1106, T1109). The ledger is keyed by market and contract, but
  neither case is tested.
- **The CLI's own `--code` check.** The writers' checks are tested; the script's is not.
- **Production.** The rollout (T1131) is not done: production counts first, then `0032` outside the Monday 04:31
  UTC window, the deploy, and a hand restart of every settlement worker.
