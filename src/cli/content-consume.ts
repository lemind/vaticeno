// npm run content:consume — the repost consumer of `feed.post` (spec 012 T1221): runs until SIGTERM. Obeys
// ENABLE_FEED, FEED_DRY_RUN and every feed cap, as the verdict timer does.
import { buildContentDeps } from '../content/wire.js';
import { startRepostConsumer } from '../content/repost-consumer.js';
import { connectRabbit } from '../events/rabbit.js';
import { log } from '../log.js';
import { buildDeps, runCli } from './run.js';

await runCli('content-consume', async (config) => {
  if (!config.ENABLE_FEED) {
    log('info', 'feed off: no consumer', { event: 'feed.off', job: 'consume' });
    return;
  }
  if (!config.RABBITMQ_URL) throw new Error('RABBITMQ_URL is not set');
  const deps = buildDeps(config);
  const rabbit = await connectRabbit(config.RABBITMQ_URL);
  await startRepostConsumer(
    { db: deps.db, content: buildContentDeps(deps, config) },
    rabbit.channel,
  );
  await new Promise<void>((resolve) => {
    for (const signal of ['SIGTERM', 'SIGINT'] as const)
      process.once(signal, () => resolve());
  });
  await rabbit.close();
});
