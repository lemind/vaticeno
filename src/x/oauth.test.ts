// Spec 012 FR-1225: the X login is sealed with X_TOKEN_KEY; the row alone never yields a usable token. The refresh
// race of ADR 014 runs against Postgres in tests/integration/bot-state.test.ts.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { openToken, sealToken } from './oauth.js';

const token = {
  access_token: 'access-secret',
  refresh_token: 'refresh-secret',
  expires_at: '2027-01-01T00:00:00.000Z',
  scope: 'tweet.read tweet.write',
};

test('a sealed token opens with its key and holds no token in clear', () => {
  const key = randomBytes(32);
  const sealed = sealToken(token, key);
  assert.deepEqual(openToken(sealed, key), token);
  const stored = Buffer.concat([sealed.ciphertext, sealed.iv, sealed.authTag]);
  assert.equal(stored.includes('access-secret'), false);
  assert.equal(stored.includes('refresh-secret'), false);
});

test('two seals of one token differ: a fresh iv each time', () => {
  const key = randomBytes(32);
  assert.notDeepEqual(sealToken(token, key).iv, sealToken(token, key).iv);
});

test('a wrong key or a changed byte fails loudly', () => {
  const sealed = sealToken(token, randomBytes(32));
  assert.throws(() => openToken(sealed, randomBytes(32)), /wrong key/);
  const key = randomBytes(32);
  const tampered = sealToken(token, key);
  tampered.ciphertext[0]! ^= 1;
  assert.throws(() => openToken(tampered, key), /wrong key/);
});

test('a row sealed under another key id is refused', () => {
  const key = randomBytes(32);
  assert.throws(
    () => openToken({ ...sealToken(token, key), keyId: 2 }, key),
    /key 2/,
  );
});
