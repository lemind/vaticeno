import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadCoreConfig, xApiBase } from './config.js';

const DB = 'postgres://postgres:dev@localhost:5432/vaticeno';

test('replay mode needs only DATABASE_URL', () => {
  const config = loadCoreConfig({ DATABASE_URL: DB, GEMINI_API_KEY: '' });
  assert.equal(config.LLM_MODE, 'replay');
  assert.equal(config.GEMINI_API_KEY, undefined);
  assert.equal(config.PORT, 3000);
});

test('live and record modes require the API key; model ids always have a default', () => {
  for (const mode of ['live', 'record']) {
    assert.throws(
      () => loadCoreConfig({ DATABASE_URL: DB, LLM_MODE: mode }),
      /GEMINI_API_KEY/,
    );
  }
  assert.equal(
    loadCoreConfig({
      DATABASE_URL: DB,
      LLM_MODE: 'live',
      GEMINI_API_KEY: 'k',
      ARBITER_MODEL: 'd',
    }).ARBITER_MODEL,
    'd',
  );
  assert.equal(
    loadCoreConfig({ DATABASE_URL: DB, NORMALIZER_MODEL: '' }).NORMALIZER_MODEL,
    'gemini-3.1-flash-lite',
  );
});

test('DATABASE_URL is required and must be postgres', () => {
  assert.throws(() => loadCoreConfig({}), /DATABASE_URL/);
  assert.throws(() => loadCoreConfig({ DATABASE_URL: 'mysql://x' }), /postgres/);
});

// The feed must never post by accident: off, and dry-run even when switched on (spec 002 FR-007).
test('the content feed is off and dry-run by default', () => {
  const config = loadCoreConfig({ DATABASE_URL: DB });
  assert.equal(config.ENABLE_FEED, false);
  assert.equal(config.FEED_DRY_RUN, true);
  assert.equal(config.FEED_DAILY_USD_CAP, 0.15);
  // `.env.example` ships the cap blank: an empty line must mean "unset", never 0 and never an error.
  const blank = loadCoreConfig({ DATABASE_URL: DB, FEED_DAILY_USD_CAP: '' });
  assert.equal(blank.FEED_DAILY_USD_CAP, 0.15);
  assert.equal(
    loadCoreConfig({ DATABASE_URL: DB, ENABLE_FEED: 'true', ENABLE_JOBS: 'true' })
      .FEED_DRY_RUN,
    true,
  );
  // The feed runs from systemd timers, not the bot's scheduler, so it no longer needs ENABLE_JOBS.
  assert.equal(
    loadCoreConfig({ DATABASE_URL: DB, ENABLE_FEED: 'true' }).ENABLE_FEED,
    true,
  );
});

test('a Tron entry in WAGER_NETWORKS is refused until ENABLE_TRON is true (spec 007, paused)', () => {
  const A = '0x' + '11'.repeat(20);
  const WAGER_NETWORKS = `728126428:2:${A}:TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t`;
  assert.throws(
    () => loadCoreConfig({ DATABASE_URL: DB, WAGER_NETWORKS }),
    /Tron is switched off/,
  );
  assert.equal(
    loadCoreConfig({ DATABASE_URL: DB, WAGER_NETWORKS, ENABLE_TRON: 'true' })
      .ENABLE_TRON,
    true,
  );
});

test('spec 012 settings: defaults leave every new part off', () => {
  const config = loadCoreConfig({ DATABASE_URL: DB });
  assert.deepEqual(config.KAFKA_BROKERS, []);
  assert.equal(config.RABBITMQ_URL, undefined);
  assert.equal(config.REDIS_URL, undefined);
  assert.equal(config.DATABASE_POOLER, 'session');
  assert.equal(config.RATE_LIMIT_PER_MINUTE, 120);
  assert.deepEqual(config.TRUSTED_PROXIES, ['127.0.0.1', '::1']);
  assert.equal(config.METRICS_PORT, undefined);
  assert.equal(config.EXPORT_MAX_CONCURRENT, 1);
  assert.equal(config.X_TOKEN_KEY, undefined);
});

test('the transaction pooler refuses jobs', () => {
  assert.throws(
    () =>
      loadCoreConfig({
        DATABASE_URL: DB,
        DATABASE_POOLER: 'transaction',
        ENABLE_JOBS: 'true',
      }),
    /DATABASE_POOLER/,
  );
  const web = loadCoreConfig({ DATABASE_URL: DB, DATABASE_POOLER: 'transaction' });
  assert.equal(web.DATABASE_POOLER, 'transaction');
});

test('production refuses the stub hosts', () => {
  for (const name of ['X_API_BASE', 'GEMINI_BASE_URL']) {
    const env = { DATABASE_URL: DB, [name]: 'http://stub:8080' };
    assert.equal(loadCoreConfig(env)[name as 'X_API_BASE'], 'http://stub:8080');
    assert.throws(
      () => loadCoreConfig({ ...env, NODE_ENV: 'production' }),
      new RegExp(name),
    );
  }
  assert.equal(xApiBase({}), 'https://api.x.com');
  assert.equal(xApiBase({ X_API_BASE: 'http://stub:8080/' }), 'http://stub:8080');
  assert.throws(
    () => xApiBase({ X_API_BASE: 'http://stub:8080', NODE_ENV: 'production' }),
    /production/,
  );
});

test('X_TOKEN_KEY is 32 bytes of base64; proxies are addresses or ranges', () => {
  const key = Buffer.alloc(32, 7).toString('base64');
  assert.equal(
    loadCoreConfig({ DATABASE_URL: DB, X_TOKEN_KEY: key }).X_TOKEN_KEY,
    key,
  );
  assert.throws(
    () =>
      loadCoreConfig({
        DATABASE_URL: DB,
        X_TOKEN_KEY: Buffer.alloc(16).toString('base64'),
      }),
    /X_TOKEN_KEY/,
  );
  assert.deepEqual(
    loadCoreConfig({
      DATABASE_URL: DB,
      TRUSTED_PROXIES: '127.0.0.1, 10.42.0.0/16,::1',
    }).TRUSTED_PROXIES,
    ['127.0.0.1', '10.42.0.0/16', '::1'],
  );
  for (const bad of ['*', '10.0.0.0/33', 'caddy'])
    assert.throws(
      () => loadCoreConfig({ DATABASE_URL: DB, TRUSTED_PROXIES: bad }),
      /TRUSTED_PROXIES/,
    );
  assert.throws(
    () => loadCoreConfig({ DATABASE_URL: DB, PORT: '3000', METRICS_PORT: '3000' }),
    /METRICS_PORT/,
  );
});
