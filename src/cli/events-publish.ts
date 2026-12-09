// npm run events:publish [-- --broker kafka|rabbitmq] — the publisher (spec 012 T1215): runs until SIGTERM, one
// loop per broker. A broker with no address configured refuses to start: nothing else needs the brokers.
import { getDb, getLockSql } from '../db/client.js';
import { createKafka, kafkaSink } from '../events/kafka.js';
import { type Broker, type BrokerSink, runPublisher } from '../events/publisher.js';
import { connectRabbit, rabbitSink } from '../events/rabbit.js';
import { cliArgs, runCli } from './run.js';

await runCli('events-publish', async (config) => {
  const { values } = cliArgs({ broker: { type: 'string' } });
  const brokers: Broker[] =
    values.broker === undefined
      ? ['kafka', 'rabbitmq']
      : values.broker === 'kafka' || values.broker === 'rabbitmq'
        ? [values.broker]
        : (() => {
            throw new Error('--broker is kafka or rabbitmq');
          })();
  const stop = new AbortController();
  for (const signal of ['SIGTERM', 'SIGINT'] as const)
    process.once(signal, () => stop.abort());

  const closers: Array<() => Promise<void>> = [];
  const sinks: BrokerSink[] = [];
  if (brokers.includes('kafka')) {
    if (config.KAFKA_BROKERS.length === 0)
      throw new Error('KAFKA_BROKERS is not set');
    const sink = await kafkaSink(
      createKafka(config.KAFKA_BROKERS, 'vaticeno-publisher'),
    );
    closers.push(sink.close);
    sinks.push(sink);
  }
  if (brokers.includes('rabbitmq')) {
    if (!config.RABBITMQ_URL) throw new Error('RABBITMQ_URL is not set');
    const rabbit = await connectRabbit(config.RABBITMQ_URL);
    closers.push(rabbit.close);
    sinks.push(rabbitSink(rabbit.channel, new Set(config.FEED_SHOW_AUTHOR_IDS)));
  }
  try {
    await Promise.all(
      sinks.map((sink) =>
        runPublisher(getDb(), getLockSql(), sink, { signal: stop.signal }),
      ),
    );
  } finally {
    for (const close of closers) await close();
  }
});
