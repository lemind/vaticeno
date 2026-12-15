// npm run load:events -- --count N — an event burst through both brokers (spec 012 T1242): N new seeded claims, each
// with its events, written as fast as the pool allows. Local databases only.
import { getDb } from '../db/client.js';
import { log } from '../log.js';
import {
  assertLocalDatabase,
  insertSeedClaim,
  settlementNetworks,
} from './local-seed.js';
import { cliArgs, runCli } from './run.js';

const IN_FLIGHT = 20; // more than the pool's connections, so the pool, not this loop, is the limit

await runCli('load-events', async (config) => {
  const { values } = cliArgs({ count: { type: 'string', default: '1000' } });
  const count = Number(values.count);
  if (!Number.isInteger(count) || count < 1)
    throw new Error('--count is a whole number');
  assertLocalDatabase(config.DATABASE_URL);
  const networks = settlementNetworks(config);
  const now = Date.now();
  const started = performance.now();
  let next = 0;
  const writer = async () => {
    while (next < count) {
      const index = next++;
      await insertSeedClaim(getDb(), {
        index,
        locked: index % 2 === 0,
        networks,
        now,
      });
    }
  };
  await Promise.all(Array.from({ length: IN_FLIGHT }, writer));
  const seconds = (performance.now() - started) / 1000;
  log('info', 'event burst written', {
    event: 'load.events',
    claims: count,
    events: count + Math.ceil(count / 2),
    seconds: Number(seconds.toFixed(1)),
  });
});
