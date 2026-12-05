# 012 — One reading of a post, for every path into the normalizer

**Date**: 2026-12-05 · **Decided by**: architecture review (spec 010) · **Status**: implemented (1.17.2, spec 010), awaiting the owner's review ·
**Relates to**: `docs/architecture/assessment.md` class A, 004 T428, T439

## What triggered it

Five paths hand an X post to the contract normalizer, and each one prepares the text itself. T428 (strip
t.co links) and T439 (keep the handles the author typed; drop X's reply prefix and our own handle) were
each applied to three of them. Today a fix under the bot's answer reaches the model with every handle
stripped, and an edit found at lock reaches it raw: prefix, `@vaticeno` and links included. That is the
shape T428 was fixed for, and it now expires the claim instead of refusing it.

## The decision

- `src/lifecycle/post-text.ts` exports `readPost(raw, typedFrom, botHandle)`. It returns a `PostReading`
  with every view a path uses: `body` for routing and commands (handles off, as today), `forModel` for the
  normalizer (the T428 and T439 rules), and `posted`, the post as written.
- `evaluateClaimText`, `submitClaim` and `amendClaim` take the `PostReading`, not loose strings.
  `PostReading` carries a brand that only `readPost` sets, so the type checker rejects a raw string at any
  current or future call site.
- Every path builds its reading with `readPost`: the new-claim path, the parent path and edited mentions
  in `bot/mentions.ts`, the fix path, the lock job (`lifecycle/lock.ts`) and `claim:recheck`.

## What changes in behaviour (intended)

- A fix keeps the handles the author typed ("make it @bob's followers") instead of losing them.
- An edit found at lock is read without X's prefix, our handle or t.co links, as the original was.
- `claim:recheck` reads the post the same way.

Nothing else changes. Routing still keys on `body`. The follower-account check still reads `posted`, the
whole post, so the account a claim is about is decided exactly as before (spec 010, open question 1).

## Alternatives considered

- **Fix the two wrong call sites in place.** That is what T428 and T439 did, and it is why this ADR exists.
- **Store the prepared text on the claim.** Not allowed: no post text is stored (INIT_SPEC §6.9).

## Risks

A model that leaned on the bot's own handle or a t.co link at lock would now see a slightly different
text. Both were removed from every other path on purpose (T428, T439), so this brings lock in line.
