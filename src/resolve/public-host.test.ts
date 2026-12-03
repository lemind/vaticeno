// Fetches go only to the public internet (009 T901a).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertPublicUrl, HostRefused, isPrivateAddress } from './public-host.js';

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
  ])
    assert.ok(isPrivateAddress(ip), ip);
  for (const ip of ['8.8.8.8', '172.32.0.1', '2a00:1450::1'])
    assert.ok(!isPrivateAddress(ip), ip);
});

test('a host is checked by every address it resolves to', async () => {
  await assertPublicUrl('https://example.com/a', async () => ['93.184.216.34']);
  await assert.rejects(
    assertPublicUrl('https://inside.example/a', async () => [
      '93.184.216.34',
      '10.0.0.2',
    ]),
    HostRefused,
  );
  await assert.rejects(assertPublicUrl('http://127.0.0.1/admin'), HostRefused);
  await assert.rejects(assertPublicUrl('file:///etc/passwd'), HostRefused);
});
