// npm run events:invalidate — the page-cache reader of the event log (spec 012 T1225), group `page-cache:v1`: runs
// until SIGTERM. Needs KAFKA_BROKERS and REDIS_URL; with no cache there is nothing to drop.
import { createCache } from '../cache/redis.js';
import { getDb } from '../db/client.js';
import { runInvalidator } from '../events/invalidator.js';
import { createKafka } from '../events/kafka.js';
import { runCli } from './run.js';

await runCli(
  'events-invalidate',
  async (config) => {
    if (config.KAFKA_BROKERS.length === 0)
      throw new Error('KAFKA_BROKERS is not set');
    if (!config.REDIS_URL) throw new Error('REDIS_URL is not set');
    const cache = createCache(config.REDIS_URL);
    const consumer = await runInvalidator(
      getDb(),
      createKafka(config.KAFKA_BROKERS, 'vaticeno-invalidator'),
      cache,
    );
    await new Promise<void>((resolve) => {
      for (const signal of ['SIGTERM', 'SIGINT'] as const)
        process.once(signal, () => resolve());
    });
    await consumer.disconnect(); // the message in hand finishes and its offset is committed
    await cache.close();
  },
  { metrics: true },
);
