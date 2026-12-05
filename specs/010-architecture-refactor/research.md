# Research: One authoritative place per rule

The investigation itself is `docs/architecture/assessment.md`. This file records the implementation choices.

- **Where the post reading lives.** Decision: `src/lifecycle/post-text.ts`. Rationale: the lock job
  (`lifecycle/`) needs it, and `lifecycle/` must not import `bot/`. Alternative: `bot/`, which would add a
  `lifecycle → bot` edge.
- **Forcing every caller through it.** Decision: a `unique symbol` brand on `PostReading`. Rationale: the
  type checker rejects a raw string at every current and future call site, at no runtime cost.
  Alternative: a lint rule. The repository has no ESLint, and AGENTS.md forbids new dependencies without
  approval.
- **Published verdict as a view.** Decision: a plain view with `security_invoker = true` (Postgres 15+;
  Supabase runs 15+, local Docker 16). Rationale: it cannot drift, and RLS still applies per role.
  Alternatives: a trigger-kept table (can drift), or a TypeScript helper (Python cannot use it).
- **Drizzle and the view.** Decision: `pgView(name, columns).existing()`. Drizzle 0.45 supports it, and
  `drizzle-kit` then leaves the view to the hand-written migration, as with every migration since 0013.
- **VOID rule for existing rows.** Decision: `NOT VALID`. Rationale: VOIDs published before 2026-12-03 must
  not be rewritten, and Postgres then checks inserts and updates only.
- **Correction after confirmation.** Decision: refuse through the worker's mismatch path. Rationale: the
  settlement policy holds a disputed verdict rather than move money on an unconfirmed one. Alternative:
  rewrite the outbox outcome. Rejected, because it moves money on a verdict nobody reconfirmed.
- **Token lock.** Decision: a blocking `pg_advisory_lock` on a reserved connection (the job lock's pattern,
  session pooler). Rationale: released when the connection dies. Alternative: a lock file, left behind on a
  crash.
