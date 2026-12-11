// npm run content:consume — the repost consumer of `feed.post` (spec 012 T1221): runs until SIGTERM. Obeys
// ENABLE_FEED, FEED_DRY_RUN and every feed cap, as the verdict timer does.
import { buildContentDeps } from '../content/wire.js';
import { startRepostConsumer } from '../content/repost-consumer.js';
import { connectRabbit } from '../events/rabbit.js';
import { log } from '../log.js';
import { buildDeps, runCli } from './run.js';

await runCli(
  'content-consume',
  async (config) => {
    if (!config.ENABLE_FEED) {
      log('info', 'feed off: no consumer', { event: 'feed.off', job: 'consume' });
      return;
    }
    if (!config.RABBITMQ_URL) throw new Error('RABBITMQ_URL is not set');
    const deps = buildDeps(config);
    // Before the broker: a config error then exits, where an open connection would keep the process up.
    const content = buildContentDeps(deps, config);
    const rabbit = await connectRabbit(config.RABBITMQ_URL);
    const consumer = await startRepostConsumer(
      { db: deps.db, content },
      rabbit.channel,
    );
    // A lost channel or connection exits with an error, so the service manager restarts the consumer afresh.
    const lost = await Promise.race([
      rabbit.closed.then(() => true),
      new Promise<false>((resolve) => {
        for (const signal of ['SIGTERM', 'SIGINT'] as const)
          process.once(signal, () => resolve(false));
      }),
    ]);
    await consumer.stop(); // the task in hand finishes before the database closes
    await rabbit.close(); // a channel closed alone leaves its connection open, which would keep the process up
    if (lost) throw new Error('rabbitmq channel or connection lost');
  },
  { metrics: true },
);
