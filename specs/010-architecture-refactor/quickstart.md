# Quickstart: verifying spec 010

Local only, free (stub models, Docker Postgres).

```bash
docker compose up -d && npm run db:migrate     # applies 0031
npm run typecheck && npm test && npm run test:integration
.venv/bin/pytest settle status && .venv/bin/ruff check .
npm run format:check
```

What each class's proof is:

| Class | Test |
|---|---|
| A, post reading | `tests/integration/post-reading.test.ts`: one X-shaped post through all six paths |
| D, published verdict | `tests/integration/published-verdict.test.ts`: every surface agrees; constraint refuses machine VOID; `settle/tests` correction-after-confirm |
| E, reply gate | `tests/integration/reply-gate.test.ts`: STOP across every notice path; audit stays quiet |
| H, token | `src/x/oauth.test.ts`: two concurrent expired requests, one refresh |

Production: `npx tsx --env-file=.env.production src/cli/db-migrate.ts`, then `deploy/deploy.sh`.
