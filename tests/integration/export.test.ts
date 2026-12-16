// Spec 012 US8 (T1251, SC-1207): the verdict history streams at the client's pace. A slow client gets the whole
// file with the server's memory flat; a client that leaves, or the time limit, ends the transaction at once.
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { createVerdictExport, type VerdictExport } from '../../src/web/export.js';
import { buildServer } from '../../src/web/server.js';
import { insertClaim, setupTestDb, type TestDb } from './helpers.js';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;

const VERDICTS = 100_000;

let t: TestDb;
before(async () => {
  t = await setupTestDb();
  // Void verdicts need no evidence row; the view reads only final resolutions.
  await t.sql`
    insert into claims (slug, source_tweet_id, summon_tweet_id, source_version, author_x_user_id, status,
      deadline_at)
    select 'v' || lpad(i::text, 6, '0'), (1e12 + i)::text, (2e12 + i)::text, 'v1', '200', 'draft',
      timestamptz '2026-01-01' + i * interval '1 minute'
    from generate_series(1, ${VERDICTS}) i`;
  await t.sql`
    insert into resolutions (claim_id, outcome, void_reason, decided_by, review_status, decided_at)
    select id, 'void', 'unresolvable', 'human', 'final', deadline_at + interval '1 hour' from claims`;
  // The first verdict corrected a year later: its line names the correction's decider and time, so it comes last.
  await t.sql`
    insert into corrections (claim_id, from_outcome, to_outcome, reason, decided_by, chain_reason, created_at)
    select id, 'void', 'hit', 'test', 'arbiter', 1, timestamptz '2027-01-01' from claims where slug = 'v000001'`;
});
after(async () => {
  await t.close();
});

// A server on a real socket: `inject` has no socket, so neither pace nor a client leaving could be tested.
async function serve(opts: { maxMs?: number; stallMs?: number } = {}) {
  const verdictExport = createVerdictExport({
    url: t.url,
    maxConcurrent: 1,
    ...opts,
  });
  const app = buildServer({ db: t.db, verdictExport });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  return {
    app,
    base,
    verdictExport,
    close: () => app.close(), // ends the export first, as in production (preClose)
  };
}

function get(url: string): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    http.get(url, { agent: false }, resolve).on('error', reject);
  });
}

// Transactions other than this test's own, in the test database: an export's, while it runs.
async function openTransactions() {
  const [row] = await t.sql<{ n: number }[]>`
    select count(*)::int as n from pg_stat_activity
    where datname = current_database() and xact_start is not null and pid <> pg_backend_pid()`;
  return row!.n;
}

async function until(check: () => Promise<boolean>, ms = 5_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await sleep(50);
  }
  return false;
}

async function waitForExports(verdictExport: VerdictExport) {
  assert.ok(
    await until(async () => verdictExport.running() === 0),
    'the export ended',
  );
}

describe('GET /verdicts.csv', () => {
  test('a slow client gets every verdict, oldest first, with memory flat', async () => {
    const server = await serve();
    try {
      gc();
      const idle = used();
      let peak = idle;
      const res = await get(`${server.base}/verdicts.csv`);
      assert.equal(res.statusCode, 200);
      assert.equal(res.headers['content-type'], 'text/csv; charset=utf-8');
      assert.equal(res.headers['transfer-encoding'], 'chunked');
      let lines = 0;
      let tail = ''; // the last line only: the test keeps no more of the file than the server does
      let chunks = 0;
      for await (const chunk of res) {
        const text = String(chunk);
        lines += text.split('\n').length - 1;
        const part = tail + text;
        tail = part.slice(part.lastIndexOf('\n', part.length - 2) + 1);
        chunks += 1;
        if (chunks % 50 === 0) {
          gc();
          peak = Math.max(peak, used());
        }
        await sleep(2); // the slow client
      }
      assert.equal(lines, VERDICTS + 1, 'a header and one line per verdict');
      assert.equal(
        tail.trim(),
        `v000001,${minutes(1).toISOString()},hit,arbiter,2027-01-01T00:00:00.000Z,true`,
      );
      assert.ok(
        peak <= idle * 1.1,
        `memory ${(peak / 1e6).toFixed(1)} MB against ${(idle / 1e6).toFixed(1)} MB idle`,
      );
    } finally {
      await server.close();
    }
  });

  test('a client that leaves mid-file leaves no open transaction', async () => {
    const server = await serve();
    try {
      const res = await get(`${server.base}/verdicts.csv`);
      res.pause(); // the server fills the socket and waits on the cursor
      await sleep(300);
      assert.equal(
        await openTransactions(),
        1,
        'the export holds its transaction while it waits',
      );
      res.destroy();
      assert.ok(
        await until(async () => (await openTransactions()) === 0),
        'transaction ended',
      );
      await waitForExports(server.verdictExport);
    } finally {
      await server.close();
    }
  });

  test('an export past its time limit is cut off and its transaction ended', async () => {
    const server = await serve({ maxMs: 500 });
    try {
      const res = await get(`${server.base}/verdicts.csv`);
      res.pause();
      const closed = new Promise((resolve) => res.once('close', resolve));
      await sleep(200);
      assert.equal(await openTransactions(), 1);
      // Still paused at the limit, so a fast machine cannot finish the file first.
      assert.ok(
        await until(async () => (await openTransactions()) === 0),
        'transaction ended',
      );
      res.resume(); // reads what was sent before the cut
      await closed;
      assert.equal(res.complete, false, 'the file ends short');
      await waitForExports(server.verdictExport);
    } finally {
      await server.close();
    }
  });

  test('a client that takes nothing for the stall limit is cut off', async () => {
    const server = await serve({ stallMs: 300 });
    try {
      const res = await get(`${server.base}/verdicts.csv`);
      res.pause();
      await waitForExports(server.verdictExport); // a paused response reports nothing: the export's end is the sign
      assert.equal(await openTransactions(), 0, 'transaction ended');
      const closed = new Promise((resolve) => res.once('close', resolve));
      res.resume(); // reads what was sent before the cut
      await closed;
      assert.equal(res.complete, false, 'the file ends short');
    } finally {
      await server.close();
    }
  });

  test('a slow but steady client is never taken for a stalled one', async () => {
    // 1.5 s, not 300 ms: on loopback the TCP window opens in steps of about 64 KB, not per read, and this process
    // is also the server, so a busy event loop delays both.
    const server = await serve({ stallMs: 1_500 });
    let res: http.IncomingMessage | undefined;
    try {
      res = await get(`${server.base}/verdicts.csv`);
      res.pause();
      await sleep(200); // the socket's buffers fill
      for (let i = 0; i < 30; i++) {
        res.read(8_192); // 80 KB a second, for two stall limits: never the whole file
        await sleep(100);
      }
      assert.equal(server.verdictExport.running(), 1, 'still downloading');
    } finally {
      res?.destroy();
      await server.close();
    }
  });

  test('HEAD runs no export, and a shutdown ends a running one at once', async () => {
    const server = await serve();
    let res: http.IncomingMessage | undefined;
    try {
      const head = await server.app.inject({ method: 'HEAD', url: '/verdicts.csv' });
      assert.equal(head.statusCode, 200);
      assert.equal(head.headers['content-type'], 'text/csv; charset=utf-8');
      assert.equal(
        head.headers['content-disposition'],
        'attachment; filename="vaticeno-verdicts.csv"',
      );
      assert.equal(server.verdictExport.running(), 0);
      res = await get(`${server.base}/verdicts.csv`);
      res.pause();
      await sleep(200);
      const started = Date.now();
      await server.app.close(); // held by the download unless preClose ends it first
      assert.ok(
        Date.now() - started < 2_000,
        'the server closed without waiting for the client',
      );
      assert.ok(
        await until(async () => (await openTransactions()) === 0),
        'transaction ended',
      );
    } finally {
      res?.destroy();
      await server.close().catch(() => {}); // closed already unless an assertion failed first
    }
  });

  test('a second export waits its turn, and pages still answer during a slow one', async () => {
    const server = await serve();
    const claim = await insertClaim(t.sql, 'draft'); // a claim with a page; it has no verdict
    let first: http.IncomingMessage | undefined;
    try {
      first = await get(`${server.base}/verdicts.csv`);
      first.pause();
      await sleep(200);
      const second = await get(`${server.base}/verdicts.csv`);
      assert.equal(second.statusCode, 429);
      assert.equal(second.headers['retry-after'], '60');
      second.resume();
      const page = await server.app.inject({
        method: 'GET',
        url: `/claim/${claim.slug}`,
      });
      assert.equal(page.statusCode, 200);
      first.destroy();
      await waitForExports(server.verdictExport);
    } finally {
      first?.destroy(); // an open download would hold the server's close
      await server.close();
    }
  });
});

// The heap and the buffers outside it: a stream's chunks are Buffers, which `heapUsed` alone never counts.
function used(): number {
  const { heapUsed, external } = process.memoryUsage();
  return heapUsed + external;
}

function minutes(i: number): Date {
  return new Date(Date.parse('2026-01-01T00:00:00Z') + i * 60_000);
}
