import assert from 'node:assert/strict';
import { test } from 'node:test';
import { recordPost, type WeekCounts } from './record-posts.js';

test('the record: counts only; the same numbers or an empty week post nothing', () => {
  const counts: WeekCounts = {
    recorded: 4,
    cameDue: 3,
    hit: 1,
    miss: 1,
    void: 1,
    open: 6,
  };
  assert.equal(
    recordPost(counts, null),
    'The week on the record: 4 recorded, 3 came due — 1 HIT, 1 MISS, 1 VOID. 6 still open.',
  );
  assert.equal(recordPost(counts, { ...counts }), null);
  assert.equal(
    recordPost({ recorded: 0, cameDue: 0, hit: 0, miss: 0, void: 0, open: 0 }, null),
    null,
  );
});
