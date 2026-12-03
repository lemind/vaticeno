import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderStatement } from '../contract/render.js';
import { ContractSchema, type PriceTerms } from '../contract/schema.js';
import { comparePriceWindow } from './price-evidence.js';

// "BTC won't hit 150k by EOY" (008 FR-805): every close must stay below.
const wontHit: PriceTerms = {
  provider: 'coinbase',
  product_id: 'BTC-USD',
  comparison: 'CLOSE_BELOW',
  threshold: 150_000,
  window_mode: 'every_day',
};
const DAYS = ['2026-12-29', '2026-12-30', '2026-12-31'];
const candles = (...closes: number[]) =>
  closes.map((close, i) => ({ day: DAYS[i]!, close }));

test('every day: all closes on the author side → HIT on the last day', () => {
  assert.deepEqual(
    comparePriceWindow(wontHit, DAYS, candles(140_000, 149_999, 120_000)),
    {
      says: 'hit',
      eventDate: '2026-12-31',
      value: 120_000,
    },
  );
});

test('every day: one close past the line → MISS on that day, even with a later gap', () => {
  assert.deepEqual(comparePriceWindow(wontHit, DAYS, candles(140_000, 151_000)), {
    says: 'miss',
    eventDate: '2026-12-30',
    value: 151_000,
  });
});

test('every day: equal to the threshold is past the line (strict, as CLOSE_ABOVE is)', () => {
  assert.equal(
    comparePriceWindow(wontHit, DAYS, candles(150_000, 1, 1)).says,
    'miss',
  );
});

test('every day: a missing close is never a HIT, only pending', () => {
  assert.equal(
    comparePriceWindow(wontHit, DAYS, candles(140_000, 141_000)).says,
    'pending',
  );
  assert.equal(comparePriceWindow(wontHit, [], []).says, 'pending');
});

test('the reply says the author side: below every day until the deadline', () => {
  const contract = ContractSchema.parse({
    subject: 'BTC',
    criterion: 'BTC-USD daily close below 150000 every day until 2026-12-31',
    deadline_at: '2026-12-31T23:59:59Z',
    source: {
      kind: 'crypto_price',
      name: 'Coinbase',
      scope: 'BTC-USD daily candles',
      locator: 'https://api.exchange.coinbase.com',
      entity_id: 'BTC-USD',
      absence_is_meaningful: false,
      fallback: 'same_issuer_only',
    },
    resolution_method: 'price_feed',
    negative_condition: 'any daily close at or above 150000 before the deadline',
    price: wontHit,
  });
  assert.match(
    renderStatement(contract),
    /below \$150,000 every day until 2026-12-31/,
  );
});
