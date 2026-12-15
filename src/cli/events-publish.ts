// npm run events:publish [-- --broker kafka|rabbitmq] — the publisher (spec 012 T1215): runs until SIGTERM, one
// loop per broker. A broker with no address configured refuses to start; one that is down only backs off.
import { count, eq } from 'drizzle-orm';
import { getDb, getLockSql } from '../db/client.js';
import { BROKERS, eventPending } from '../db/schema.js';
import { createKafka, kafkaSink } from '../events/kafka.js';
import { type Broker, type BrokerSink, runPublisher } from '../events/publisher.js';
import { reconnectingRabbitSink } from '../events/rabbit.js';
import { undeliveredGauge } from '../observability/metrics.js';
import { cliArgs, runCli } from './run.js';

await runCli(
  'events-publish',
  async (config) => {
    const { values } = cliArgs({ broker: { type: 'string' } });
    let brokers: Broker[] = [...BROKERS];
    const named = BROKERS.find((broker) => broker === values.broker);
    if (named) brokers = [named];
    else if (values.broker !== undefined)
      throw new Error(`--broker is one of ${BROKERS.join(', ')}`);
    if (brokers.includes('kafka') && config.KAFKA_BROKERS.length === 0)
      throw new Error('KAFKA_BROKERS is not set');
    const rabbitUrl = config.RABBITMQ_URL;
    if (brokers.includes('rabbitmq') && !rabbitUrl)
      throw new Error('RABBITMQ_URL is not set');

    undeliveredGauge(async () => {
      const counts: Record<string, number> = {};
      for (const broker of brokers)
        counts[broker] = (
          await getDb()
            .select({ n: count() })
            .from(eventPending)
            .where(eq(eventPending.broker, broker))
        )[0]!.n;
      return counts;
    });

    const stop = new AbortController();
    for (const signal of ['SIGTERM', 'SIGINT'] as const)
      process.once(signal, () => stop.abort());

    const sinks: Array<BrokerSink & { close: () => Promise<void> }> = [];
    try {
      if (brokers.includes('kafka'))
        sinks.push(
          await kafkaSink(createKafka(config.KAFKA_BROKERS, 'vaticeno-publisher')),
        );
      if (rabbitUrl && brokers.includes('rabbitmq'))
        sinks.push(
          reconnectingRabbitSink(rabbitUrl, new Set(config.FEED_SHOW_AUTHOR_IDS)),
        );
      // A loop that dies (its lock connection lost) stops the other, and both finish before the sinks close.
      const runs = await Promise.allSettled(
        sinks.map((sink) =>
          runPublisher(getDb(), getLockSql(), sink, { signal: stop.signal }).catch(
            (error: unknown) => {
              stop.abort();
              throw error;
            },
          ),
        ),
      );
      const failed = runs.find((run) => run.status === 'rejected');
      if (failed) throw failed.reason;
    } finally {
      for (const sink of sinks) await sink.close();
    }
  },
  { metrics: true },
);
