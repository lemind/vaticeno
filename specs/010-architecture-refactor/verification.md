# Verification: spec 010

Run on 2026-12-05, local machine, Docker Postgres 16 with every migration through `0031` applied. Stub models, no
paid call, nothing posted to X.

## Baseline (before any change, commit `cdcc939`)

| Command | Result |
|---|---|
| `npm run typecheck` | exit 0 |
| `npm test` | 225 tests, 225 pass |
| `npm run test:integration` | 263 tests, 263 pass |
| `.venv/bin/pytest -q settle status` | 52 passed |
| `.venv/bin/ruff check .` | all checks passed |
| `npm run format:check` | no changed TypeScript |

## After

| Command | Result |
|---|---|
| `npm run typecheck` | exit 0 |
| `npm test` | 227 tests, 227 pass (+2: token refresh) |
| `npm run test:integration` | 282 tests, 282 pass (+19: post reading 6, published verdict 4, reply gate 7, VOID rule 1, blocking lock 1) |
| `.venv/bin/pytest -q settle status` | 53 passed (+1: correction after confirmation) |
| `.venv/bin/ruff check .` | all checks passed |
| `npm run format:check` | all matched files use Prettier code style |

There is no separate production build: the services run TypeScript through `tsx`, so the type check is the
build check. The blocking-lock test was run five times on its own after a race in the test itself was fixed
(the holder now signals that it is inside before the contender asks).

## Evidence that each correction addresses its class

Each new test was run against the old code first and failed there. The two exceptions are marked.

| Class | Test | On the old code | Now |
|---|---|---|---|
| A, fix path | `post-reading`: fix under the answer | model read `says BTC above 150k by 2026-12-31 https://t.co/AbC123` (handle lost, link kept) | `@bob says BTC above 150k by 2026-12-31` |
| A, lock edit | `post-reading`: edit at lock | model read `@carol @vaticeno @bob says … https://t.co/AbC123` | same as above |
| A, recheck | `post-reading`: hand recheck | raw post, as at lock | same as above |
| A, other paths | new claim, "this", edited mention | already right (T439) | unchanged, now pinned by the same test |
| D, settlement (Node) | `published-verdict`: confirm | outbox confirmed `hit` (stashed old `settlement.ts`) | `miss` |
| D, settlement (worker) | `test_a_verdict_corrected_after_confirmation…` | row settled as HIT | refused as a mismatch, nothing sent |
| D, home page | `published-verdict`: home | HIT 1 / MISS 0 (stashed old `home-page.ts`) | HIT 0 / MISS 1 |
| D, Friday record | `published-verdict`: record | not run on old code (the function was not exported) | HIT 0 / MISS 1 |
| D, pages | `published-verdict`: claim, author, wager | already right | unchanged, now read from the view |
| D, VOID rule | `db.test`: a final VOID needs a person | insert accepted | insert and update refused; a human VOID accepted |
| E, audit | `reply-gate`: verdict withheld | `reconcile.verdicts_owed` named it (stashed old `reconcile.ts`) | nothing owed; `verdict_withheld = 'stopped'` |
| E, recheck | `reply-gate`: hand recheck after STOP | posted (no check on that path) | nothing posted |
| E, gate | `reply-gate`: answer vs notice, allowlist, never sent vs may have landed, mark order, thread | — (new module) | pass |
| H, token | `oauth.test`: two concurrent expired requests | refresh token spent twice (stashed old `oauth.ts`) | spent once; both get the new token |

## Database invariants

- The new rule is checked in the integration database by `db.test` (insert and update refused).
- `insertLegacyResolution` (tests) writes a pre-0031 machine VOID the way production holds them (the rule
  `NOT VALID`). The verdict job still never posts one (`verdicts.test`), and settlement still isolates a broken
  claim (`settlement-outbox.test`).
- The worker test runs as `settle_rw`, which proves the role's grants and policies on the view and `corrections`.
  The status page tests (`status/`) run its verdict count through the view.

## Not verified here

- The status page's verdict count with a corrected claim (SC-1002 names eight surfaces; the status tests read the
  view, but none of them uses a correction).

- The migration on Supabase (production). It must be applied before the deploy, with the allow-listed command
  in the README. Supabase runs Postgres 15+, which `security_invoker` needs. This was not checked against the
  project.
- Live X behaviour. The token lock was tested with an in-memory lock (unit) and a real advisory lock
  (integration), not against X's token endpoint.
- A live server start. Pages were exercised through the app's own router (`inject`), not over HTTP.
