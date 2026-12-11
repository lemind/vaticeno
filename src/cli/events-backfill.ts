// npm run events:backfill — the events of every claim older than the log (spec 012 T1211a). Run by every deploy
// after the migration, before new code starts; a rerun writes nothing.
import { backfillEvents } from '../events/backfill.js';
import { buildDeps, printJson, runCli } from './run.js';

await runCli('events-backfill', async (config) => {
  printJson(await backfillEvents(buildDeps(config).db));
});
