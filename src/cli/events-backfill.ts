// npm run events:backfill — once, after drizzle/0033: the events of every claim older than the log (spec 012 T1211a).
// A rerun writes nothing.
import { backfillEvents } from '../events/backfill.js';
import { buildDeps, printJson, runCli } from './run.js';

await runCli('events-backfill', async (config) => {
  printJson(await backfillEvents(buildDeps(config).db));
});
