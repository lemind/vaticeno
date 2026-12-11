import type { Sql } from 'postgres';
import { log } from '../log.js';

// A transaction pooler hands each statement any connection, so a session lock would be taken on one and
// silently lost (spec 012 research R5). Thrown before any lock is attempted.
export function assertSessionPooler(env: NodeJS.ProcessEnv = process.env): void {
  if (env.DATABASE_POOLER === 'transaction')
    throw new Error(
      'session advisory lock refused: DATABASE_POOLER=transaction (set it to session for this process)',
    );
}

// One run of a job at a time, across cron and manual `jobs:tick` (data-model "Resolver schedule").
// Session-level advisory lock on a reserved connection: needs the session pooler, not the transaction one.
export async function withJobLock<T>(
  sql: Sql,
  name: string,
  fn: () => Promise<T>,
): Promise<{ ran: true; result: T } | { ran: false }> {
  assertSessionPooler();
  const conn = await sql.reserve();
  try {
    const [row] = await conn<
      { locked: boolean }[]
    >`select pg_try_advisory_lock(hashtext(${`job:${name}`})) as locked`;
    if (!row?.locked) {
      log('info', 'job already running elsewhere; skipped', {
        event: 'job.skipped',
        job: name,
      });
      return { ran: false };
    }
    try {
      return { ran: true, result: await fn() };
    } finally {
      await conn`select pg_advisory_unlock(hashtext(${`job:${name}`}))`;
    }
  } finally {
    conn.release();
  }
}

// Waits for the lock instead of skipping (ADR 014: one X token refresh at a time across processes). Polled with a
// try-lock and a deadline, so a holder that hangs makes this fail as an outage rather than block every post.
export async function withBlockingLock<T>(
  sql: Sql,
  name: string,
  fn: () => Promise<T>,
  { waitMs = 30_000, pollMs = 200 } = {},
): Promise<T> {
  assertSessionPooler();
  const conn = await sql.reserve();
  try {
    const deadline = Date.now() + waitMs;
    for (;;) {
      const [row] = await conn<
        { locked: boolean }[]
      >`select pg_try_advisory_lock(hashtext(${`lock:${name}`})) as locked`;
      if (row?.locked) break;
      if (Date.now() >= deadline)
        throw new Error(`lock ${name} not free after ${waitMs} ms`);
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
    try {
      return await fn();
    } finally {
      await conn`select pg_advisory_unlock(hashtext(${`lock:${name}`}))`;
    }
  } finally {
    conn.release();
  }
}
