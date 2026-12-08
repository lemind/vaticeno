// npm run state:import [-- --replace] — the bot's memory from `.state/ingest.json` and `.state/x-oauth.json` into
// Postgres, once (spec 012 T1211f). Refuses when the tables hold data, unless --replace (docs/server.md).
import { importBotState } from '../ingest/import.js';
import { buildDeps, cliArgs, printJson, runCli } from './run.js';

await runCli('state-import', async (config) => {
  const { values } = cliArgs({ replace: { type: 'boolean', default: false } });
  if (!config.X_TOKEN_KEY)
    throw new Error('X_TOKEN_KEY is not set: the X login cannot be sealed');
  printJson(
    await importBotState(buildDeps(config).db, {
      key: Buffer.from(config.X_TOKEN_KEY, 'base64'),
      replace: values.replace,
    }),
  );
});
