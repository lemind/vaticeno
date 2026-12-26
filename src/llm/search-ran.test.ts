// The rule that tells a grounded answer's search from the model's memory (spec 006 T620).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { searchRan, sentencesOf, statesPrice } from './client.js';

const english = 'x'.repeat(2800); // ~700 tokens of our own text, as odds.v7 plus a short request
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

test('a price counts only when the sentences before the JSON state it, as a decimal or a fraction', () => {
  const said = sentencesOf(
    'Paddy Power has Palace at 7.00 and Arsenal 4/9; bwin has the draw at 5.\n{"prices": [9.9]}',
  );
  assert.ok(!said.includes('9.9'), 'the JSON is not the sentences');
  assert.ok(statesPrice(said, 7));
  assert.ok(statesPrice(said, 1.44), '4/9 is 1.44');
  assert.ok(statesPrice(said, 5));
  assert.ok(!statesPrice(said, 9.9));
  assert.ok(!statesPrice(said, 4), 'the 4 of 4/9 is no price');
  assert.ok(
    !statesPrice(sentencesOf('{"prices": [2.5]}'), 2.5),
    'no sentences, nothing stated',
  );
});
