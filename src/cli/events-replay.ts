// npm run events:replay -- --broker kafka|rabbitmq [--from <ISO>] [--to <ISO>] — one broker's delivered events in
// [from, to) become pending again; the publisher re-sends them (spec 012 T1217). Prints the count.
import { replayDeliveries } from '../events/replay.js';
import { buildDeps, cliArgs, printJson, runCli } from './run.js';

await runCli('events-replay', async (config) => {
  const { values } = cliArgs({
    broker: { type: 'string' },
    from: { type: 'string' },
    to: { type: 'string' },
  });
  if (values.broker !== 'kafka' && values.broker !== 'rabbitmq')
    throw new Error('--broker kafka|rabbitmq is required');
  const at = (value: string | undefined) => {
    if (value === undefined) return undefined;
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) throw new Error(`not a time: ${value}`);
    return date;
  };
  const replayed = await replayDeliveries(buildDeps(config).db, values.broker, {
    from: at(values.from),
    to: at(values.to),
  });
  printJson({ broker: values.broker, replayed });
});
