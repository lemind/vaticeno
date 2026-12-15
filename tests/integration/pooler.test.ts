// Spec 012 T1228 (research R5): the Node client's options behind PgBouncer in transaction mode, the stand-in for
// Supabase's transaction pooler. Many concurrent (pipelined) queries on one client, transactions, and a cursor.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import postgres from 'postgres';
import { CLIENT_OPTIONS } from '../../src/db/client.js';

const POOLER =
  process.env.POOLER_URL ?? 'postgres://postgres:dev@localhost:6432/vaticeno';

let sql: postgres.Sql;
before(() => {
  sql = postgres(POOLER, CLIENT_OPTIONS);
});
after(async () => {
  await sql.end({ timeout: 5 });
});

test('400 concurrent queries on one client, five connections deep, each get their own answer', async () => {
  const answers = await Promise.all(
    Array.from(
      { length: 400 },
      (_, i) => sql<{ i: number }[]>`select ${i}::int as i`,
    ),
  );
  assert.deepEqual(
    answers.map(([row]) => row!.i),
    Array.from({ length: 400 }, (_, i) => i),
  );
});

test('a transaction keeps one server and its settings, beside concurrent queries outside it', async () => {
  const outside = Promise.all(
    Array.from(
      { length: 100 },
      () =>
        sql<
          { timeout: string }[]
        >`select current_setting('statement_timeout') as timeout`,
    ),
  );
  const inside = await Promise.all(
    Array.from({ length: 20 }, (_, n) =>
      sql.begin(async (tx) => {
        await tx`select set_config('statement_timeout', ${`${n + 1}s`}, true)`;
        const [first] = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
        await tx`select pg_sleep(0.01)`;
        const [second] = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
        const [setting] = await tx<
          { timeout: string }[]
        >`select current_setting('statement_timeout') as timeout`;
        return { same: first!.pid === second!.pid, timeout: setting!.timeout, n };
      }),
    ),
  );
  for (const run of inside) {
    assert.ok(run.same, 'every statement of a transaction on one server');
    assert.equal(run.timeout, `${run.n + 1}s`);
  }
  for (const [row] of await outside)
    assert.equal(row!.timeout, '0', 'a transaction-local setting never leaks out');
});

test('a failed transaction rolls back and the client goes on', async () => {
  await assert.rejects(
    sql.begin(async (tx) => {
      await tx`select 1`;
      await tx`select 1/0`;
    }),
    /division by zero/,
  );
  const [row] = await sql<{ ok: number }[]>`select 1 as ok`;
  assert.equal(row!.ok, 1);
});

test('a cursor inside a transaction reads every row in batches', async () => {
  let seen = 0;
  let batches = 0;
  await sql.begin(async (tx) => {
    await tx<{ n: number }[]>`select generate_series(1, 2500) as n`.cursor(
      500,
      (rows) => {
        seen += rows.length;
        batches++;
      },
    );
  });
  assert.equal(seen, 2500);
  assert.equal(batches, 5);
});
