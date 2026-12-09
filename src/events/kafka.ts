// The event log's client (specs/012-capacity-and-scaling/contracts/events.md, "Log topic"): an idempotent producer
// with acks=all, keyed by claim so one claim's events stay in one partition, in order; and the readers' consumers.
import { KafkaJS } from '@confluentinc/kafka-javascript';
import { log } from '../log.js';
import type { Envelope } from './envelope.js';
import type { BrokerSink, Delivery } from './publisher.js';

export const CLAIM_EVENTS_TOPIC = 'claim-events';

export function createKafka(brokers: string[], clientId: string): KafkaJS.Kafka {
  return new KafkaJS.Kafka({
    kafkaJS: { brokers, clientId, logLevel: KafkaJS.logLevel.WARN },
  });
}

// A batch is sent in one call and counts only when every delivery report succeeded; a failed call leaves the whole
// batch pending, and a reader's ledger absorbs any copy that did land. The producer connects on first use, and a
// failed send drops it, so a fatal producer error is one failed pass and the next pass starts a new one.
export async function kafkaSink(
  kafka: KafkaJS.Kafka,
  topic = CLAIM_EVENTS_TOPIC,
): Promise<BrokerSink & { close: () => Promise<void> }> {
  let producer: KafkaJS.Producer | null = null;
  const drop = async () => {
    const old = producer;
    producer = null;
    await old?.disconnect().catch((error: unknown) =>
      log('warn', 'kafka producer not closed', {
        event: 'events.kafka_close_failed',
        error: String(error),
      }),
    );
  };
  return {
    broker: 'kafka',
    async send(batch: Envelope[]) {
      if (!producer) {
        const fresh = kafka.producer({
          kafkaJS: { idempotent: true, acks: -1, allowAutoTopicCreation: false },
        });
        producer = fresh; // dropped below if the connect fails, so no handle is left behind
        try {
          await fresh.connect();
        } catch (error) {
          await drop();
          throw error;
        }
      }
      try {
        await producer.send({
          topic,
          messages: batch.map((event) => ({
            key: event.claimId,
            value: JSON.stringify(event),
            headers: { 'event-id': event.id },
          })),
        });
      } catch (error) {
        await drop();
        throw error;
      }
      return new Map(batch.map((event) => [event.id, 'delivered' as Delivery]));
    },
    close: drop,
  };
}

export type LogMessage = { eventId?: string; value: string };

// One consumer of the log for a reader group. A new group starts at the earliest offset unless told otherwise
// (`status-live` starts at the latest). Offsets are committed after the handler returns, so a crash re-reads.
export async function consumeLog(
  kafka: KafkaJS.Kafka,
  opts: { groupId: string; topic?: string; fromBeginning?: boolean },
  handle: (message: LogMessage) => Promise<void>,
): Promise<KafkaJS.Consumer> {
  const consumer = kafka.consumer({
    kafkaJS: { groupId: opts.groupId, fromBeginning: opts.fromBeginning ?? true },
  });
  await consumer.connect();
  await consumer.subscribe({ topics: [opts.topic ?? CLAIM_EVENTS_TOPIC] });
  await consumer.run({
    eachMessage: async ({ message }) => {
      const header =
        'headers' in message ? message.headers?.['event-id'] : undefined;
      await handle({
        eventId: header === undefined ? undefined : String(header),
        value: message.value?.toString('utf8') ?? '',
      });
    },
  });
  return consumer;
}
