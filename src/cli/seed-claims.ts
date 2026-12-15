// npm run seed:claims -- --count 200 — claims for the local cluster's pages and load runs (spec 012 T1236): half
// drafts in their edit window, half locked and waiting on their deadline, each with its events. Local databases only.
import { getDb } from '../db/client.js';
import { log } from '../log.js';
import {
  assertLocalDatabase,
  insertSeedClaim,
  settlementNetworks,
} from './local-seed.js';
import { cliArgs, runCli } from './run.js';

await runCli('seed-claims', async (config) => {
  const { values } = cliArgs({ count: { type: 'string', default: '200' } });
  const count = Number(values.count);
  if (!Number.isInteger(count) || count < 1)
    throw new Error('--count is a whole number');
  assertLocalDatabase(config.DATABASE_URL);
  const networks = settlementNetworks(config);
  const now = Date.now();
  for (let index = 0; index < count; index++)
    await insertSeedClaim(getDb(), {
      index,
      locked: index % 2 === 0,
      networks,
      now,
    });
  log('info', 'claims seeded', { event: 'seed.claims', count });
});
