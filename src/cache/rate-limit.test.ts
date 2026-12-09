// The per-address limit (spec 012 T1226): counted in this process when there is no cache, and a forwarded address
// believed only from a trusted proxy.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { addRateLimit } from './rate-limit.js';
import { noCache } from './redis.js';

function server(trustProxy: string[] | false) {
  const app = Fastify({ trustProxy });
  addRateLimit(app, noCache, 2, () => 90_000); // 30 s into a window
  app.get('/', async () => 'ok');
  return app;
}

const hit = (
  app: ReturnType<typeof server>,
  remoteAddress: string,
  forwarded?: string,
) =>
  app.inject({
    url: '/',
    remoteAddress,
    headers: forwarded ? { 'x-forwarded-for': forwarded } : {},
  });

test('with no cache the limit still applies, per address, with the seconds left in the window', async () => {
  const app = server(false);
  assert.equal((await hit(app, '203.0.113.1')).statusCode, 200);
  assert.equal((await hit(app, '203.0.113.1')).statusCode, 200);
  const over = await hit(app, '203.0.113.1');
  assert.equal(over.statusCode, 429);
  assert.equal(over.headers['retry-after'], '30');
  assert.equal((await hit(app, '203.0.113.2')).statusCode, 200);
});

test('a forwarded address is believed from a trusted proxy and ignored from any other socket', async () => {
  const app = server(['127.0.0.1']);
  for (const visitor of ['198.51.100.1', '198.51.100.2', '198.51.100.3'])
    assert.equal(
      (await hit(app, '127.0.0.1', visitor)).statusCode,
      200,
      'each visitor behind the proxy counts on its own',
    );
  // A client that names a fresh address each time is still counted by its socket.
  for (let i = 0; i < 2; i++)
    assert.equal((await hit(app, '203.0.113.9', `10.0.0.${i}`)).statusCode, 200);
  assert.equal((await hit(app, '203.0.113.9', '10.0.0.99')).statusCode, 429);
});
