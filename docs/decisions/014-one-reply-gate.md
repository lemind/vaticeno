# 014 — One gate for every reply, and one refresh of the X token at a time

**Date**: 2026-12-05 · **Decided by**: architecture review (spec 010) · **Status**: implemented (1.17.2, spec 010), awaiting the owner's review ·
**Relates to**: `docs/architecture/assessment.md` classes E and H, INIT_SPEC §6.5 and §6.7, constitution
IV and VI

## What triggered it

Six paths post a reply on X, and each one carries its own copy of the rules: the allowlist, STOP for
replies nobody asked for, "provably never sent" (may retry) versus "may have landed" (never retry), and
adding the reply to the claim's thread. `claim:recheck --post` has none of them. The verdict job marks a STOP
author's verdict as replied with no reply id, the exact shape the two-hourly audit reports as owed, so each
such verdict raises a false alert forever.

Separately, the service, every feed-timer process and the CLIs refresh the same rotating OAuth 2.0 token on
their own. Two refreshes from one stored refresh token leave one process holding a spent token.

## The decision

- `src/bot/reply.ts` exports `postInThread(deps, { inReplyTo, text, authorId, kind, slug?, thread? })`.
  - `kind: 'answer'` is a reply to someone who just tagged the bot. Tagging resumes after STOP
    (constitution IV), so STOP is not checked. `kind: 'notice'` is anything else (lock, verdict,
    correction, recheck), which an author who sent STOP never gets.
  - It checks the allowlist, posts through `deps.postReply` and returns `{ posted: id }`,
    `{ suppressed: 'allowlist' | 'stopped' }`, `{ notSent }` (a `PostNotSent`: the caller may undo its
    mark) or `{ uncertain }` (never retried, §6.7).
  - After a post, it adds the reply id and any ids in `thread` to the claim's `thread_tweet_ids`, as a set.
    A failure there is reported, never thrown: the post already happened.
- Each caller keeps its own durable mark before posting (the mention file, `verdict_reply_at`,
  `corrections.posted_at`) and its own caps. These differ for real reasons, and the target names merging
  them as the next step.
- `claims.verdict_withheld` (`'stopped'`) records a verdict that was deliberately not posted. The audit
  ignores those, and reports only verdicts that may have landed.
- The token: `getValidAccessToken` takes an optional `lock`. `bot/wire.ts` passes `withBlockingLock`
  (`src/jobs/lock.ts`): it polls `pg_try_advisory_lock(hashtext('lock:x-oauth-refresh'))` on a reserved
  connection and gives up after 30 seconds, which the caller reports as "never sent". Inside the lock the token
  file is read again. If another process already refreshed it, that token is used and no second refresh is sent.
  A token that is still valid takes no lock.

## What changes in behaviour (intended)

- `claim:recheck --post` respects STOP and the allowlist, and its reply joins the claim's thread.
- No false `reconcile.verdicts_owed` alert for an author who sent STOP.
- At most one token refresh at a time across processes.

## Alternatives considered

- **One table for every outbound post.** It would also merge the ledgers. It is deferred: it rewrites the
  live intake to fix defects the gate already fixes (target.md, "Considered and not chosen").
- **A lock file for the token.** A crashed process leaves the file behind. An advisory lock is released with
  its connection.

## Risks

A lock that cannot be taken (database down) must not stop a post whose token is still valid. That path
takes no lock. A refresh during a database outage fails as `PostNotSent` (`bot/wire.ts`), the same answer
as an unreadable token file today.
