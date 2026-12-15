import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import type { Db } from '../db/client.js';
import { startMetricsServer } from '../observability/metrics.js';
import { buildServer } from './server.js';

test('metrics: no METRICS_PORT, no listener at all', () => {
  assert.equal(startMetricsServer(undefined), null);
});

test('metrics: a listener of its own, pages counted by route pattern, nothing else served', async () => {
  const app = buildServer({ db: {} as Db }); // the routes asked for here never touch the database
  await app.inject({ url: '/favicon.svg' });
  await app.inject({ url: '/c/abcde' });
  const server = startMetricsServer(0)!;
  await once(server, 'listening');
  try {
    const { port } = server.address() as AddressInfo;
    const body = await (await fetch(`http://127.0.0.1:${port}/metrics`)).text();
    assert.match(
      body,
      /vaticeno_http_request_duration_seconds_count\{route="\/favicon.svg",method="GET",status="200"\} 1/,
    );
    assert.match(body, /route="\/c\/:slug",method="GET",status="308"/);
    assert.doesNotMatch(body, /abcde/, 'never the raw URL');
    assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 404);
  } finally {
    server.close();
    await app.close();
  }
});
