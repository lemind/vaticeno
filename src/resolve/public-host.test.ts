// Fetches go only to the public internet (009 T901a), checked in the lookup the connection uses.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  assertPublicUrl,
  HostRefused,
  isPrivateAddress,
  publicLookup,
} from './public-host.js';

test('private, loopback, link-local and reserved addresses are refused', () => {
  for (const ip of [
    '10.0.0.1',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.5.4',
    '192.168.1.1',
    '100.64.0.1',
    '0.0.0.0',
    '::1',
    'fd00::1',
    'fe80::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1', // how the URL parser writes [::ffff:127.0.0.1]
    '::ffff:a9fe:a9fe', // 169.254.169.254
    '::7f00:1',
    '64:ff9b::7f00:1',
    'ff02::1',
  ])
    assert.ok(isPrivateAddress(ip), ip);
  for (const ip of ['8.8.8.8', '172.32.0.1', '2a00:1450::1'])
    assert.ok(!isPrivateAddress(ip), ip);
});

test('a URL is refused for its scheme or a private IP written in it', () => {
  assert.throws(() => assertPublicUrl('http://127.0.0.1/admin'), HostRefused);
  assert.throws(() => assertPublicUrl('http://[::1]/'), HostRefused);
  assert.throws(() => assertPublicUrl('http://[::ffff:127.0.0.1]/'), HostRefused);
  assert.throws(() => assertPublicUrl('http://[::ffff:a9fe:a9fe]/'), HostRefused);
  assert.throws(() => assertPublicUrl('file:///etc/passwd'), HostRefused);
  assertPublicUrl('https://93.184.216.34/');
  assertPublicUrl('https://example.com/');
});

const ask = (resolve: (host: string) => Promise<string[]>, all: boolean) =>
  new Promise<{ error: Error | null; address: unknown }>((done) =>
    publicLookup(resolve)('host.example', { all }, (error, address) =>
      done({ error, address }),
    ),
  );

test('the connection gets only public addresses: one private answer refuses the host', async () => {
  const mixed = await ask(async () => ['93.184.216.34', '10.0.0.2'], true);
  assert.ok(mixed.error instanceof HostRefused);
  const one = await ask(async () => ['93.184.216.34'], false);
  assert.deepEqual(one, { error: null, address: '93.184.216.34' });
  const all = await ask(async () => ['93.184.216.34', '2a00:1450::1'], true);
  assert.deepEqual(all.address, [
    { address: '93.184.216.34', family: 4 },
    { address: '2a00:1450::1', family: 6 },
  ]);
});
