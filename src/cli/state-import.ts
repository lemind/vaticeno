// npm run state:import [-- --replace] — the `.state/` files into the bot's memory tables (spec 012 T1211f).
// Empty tables only, unless --replace (docs/server.md).
import { importBotState } from '../ingest/import.js';
import { tokenKey } from '../x/oauth.js';
import { buildDeps, cliArgs, printJson, runCli } from './run.js';

await runCli('state-import', async (config) => {
  const { values } = cliArgs({ replace: { type: 'boolean', default: false } });
  printJson(
    await importBotState(buildDeps(config).db, {
      key: tokenKey(),
      replace: values.replace,
    }),
  );
});
