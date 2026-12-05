// Spec 010 class H (ADR 014): processes sharing the rotating X token refresh it one at a time, and a process that
// waited uses the token the other one got instead of spending the old refresh token a second time.
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { getValidAccessToken, type RefreshLock, saveToken } from './oauth.js';

const creds = {
  clientId: 'id',
  clientSecret: 'secret',
  redirectUri: 'http://localhost/cb',
};
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

// One holder at a time, as the advisory lock gives across processes.
function memoryLock(): RefreshLock & { taken: number } {
  let tail: Promise<unknown> = Promise.resolve();
  const lock = (async <T>(refresh: () => Promise<T>) => {
    lock.taken++;
    const run = tail.then(refresh, refresh);
    tail = run.catch(() => {});
    return run;
  }) as RefreshLock & { taken: number };
  lock.taken = 0;
  return lock;
}

async function tokenFile(expiresAt: string) {
  const path = join(
    await mkdtemp(join(tmpdir(), 'vaticeno-oauth-')),
    'x-oauth.json',
  );
  await saveToken(
    { access_token: 'old', refresh_token: 'r0', expires_at: expiresAt },
    path,
  );
  return path;
}

test('two expired-token requests at once make one refresh, and both get the new token', async () => {
  const path = await tokenFile('2000-01-01T00:00:00Z');
  const used: string[] = [];
  globalThis.fetch = (async (_url: string, init: { body: URLSearchParams }) => {
    used.push(init.body.get('refresh_token')!);
    await new Promise((resolve) => setTimeout(resolve, 20));
    return new Response(
      JSON.stringify({ access_token: 'new', refresh_token: 'r1', expires_in: 7200 }),
    );
  }) as unknown as typeof fetch;
  const lock = memoryLock();
  const both = await Promise.all([
    getValidAccessToken(creds, { path, lock }),
    getValidAccessToken(creds, { path, lock }),
  ]);
  assert.deepEqual(both, ['new', 'new']);
  assert.deepEqual(used, ['r0'], 'the old refresh token is spent once');
  assert.equal(JSON.parse(await readFile(path, 'utf8')).refresh_token, 'r1');
});

test('a valid token takes no lock and makes no call', async () => {
  const path = await tokenFile(new Date(Date.now() + 3_600_000).toISOString());
  globalThis.fetch = (async () => {
    throw new Error('no refresh expected');
  }) as unknown as typeof fetch;
  const lock = memoryLock();
  assert.equal(await getValidAccessToken(creds, { path, lock }), 'old');
  assert.equal(lock.taken, 0);
});
