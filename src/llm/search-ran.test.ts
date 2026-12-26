// The rule that tells a grounded answer's search from the model's memory (spec 006 T620).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { searchRan } from './client.js';

const english = 'x'.repeat(2800); // ~700 tokens of our own text, as odds.v6 plus a short request
const none = { pages: 0, queries: 0, toolTokens: 0 };

test('listed pages, queries or tool tokens are a search', () => {
  assert.equal(
    searchRan({ ...none, pages: 1, promptTokens: 0, ownText: english }),
    true,
  );
  assert.equal(
    searchRan({ ...none, queries: 2, promptTokens: 0, ownText: english }),
    true,
  );
  assert.equal(
    searchRan({ ...none, toolTokens: 900, promptTokens: 0, ownText: english }),
    true,
  );
});

test('the 2026-12-03 tokens: 741 unsearched is memory, 1.5k searched is a search', () => {
  assert.equal(searchRan({ ...none, promptTokens: 741, ownText: english }), false);
  assert.equal(searchRan({ ...none, promptTokens: 1500, ownText: english }), true);
});

test('a long thread does not hide a search: the margin is added, not multiplied', () => {
  const long = 'x'.repeat(12000); // ~3,000 tokens
  assert.equal(searchRan({ ...none, promptTokens: 3800, ownText: long }), true);
  assert.equal(searchRan({ ...none, promptTokens: 3100, ownText: long }), false);
});

test('a thread in Japanese is not taken for a search: other characters count a token each', () => {
  const japanese = english + 'エリカ賞'.repeat(400); // 1,600 characters, ~1,600 tokens
  assert.equal(searchRan({ ...none, promptTokens: 2300, ownText: japanese }), false);
});
