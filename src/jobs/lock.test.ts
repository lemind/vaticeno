import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Sql } from 'postgres';
import { withBlockingLock, withJobLock } from './lock.js';

// Any use of the client fails the test: the guard must throw before a connection is reserved.
const untouchable = new Proxy({} as Sql, {
  get() {
    throw new Error('the database was touched');
  },
});

test('session advisory locks refuse to run behind the transaction pooler', async () => {
  const before = process.env.DATABASE_POOLER;
  process.env.DATABASE_POOLER = 'transaction';
  try {
    let ran = false;
    const job = async () => {
      ran = true;
    };
    await assert.rejects(
      withJobLock(untouchable, 'x', job),
      /DATABASE_POOLER=transaction/,
    );
    await assert.rejects(
      withBlockingLock(untouchable, 'x', job),
      /DATABASE_POOLER=transaction/,
    );
    assert.equal(ran, false);
  } finally {
    if (before === undefined) delete process.env.DATABASE_POOLER;
    else process.env.DATABASE_POOLER = before;
  }
});
