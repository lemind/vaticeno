// The event log's client (specs/012-capacity-and-scaling/contracts/events.md, "Log topic"): an idempotent producer
// with acks=all, keyed by claim so one claim's events stay in one partition, in order; and the readers' consumers.
import { KafkaJS } from '@confluentinc/kafka-javascript';
import type { Envelope } from './envelope.js';
import type { BrokerSink, Delivery } from './publisher.js';

export const CLAIM_EVENTS_TOPIC = 'claim-events';

export function createKafka(brokers: string[], clientId: string): KafkaJS.Kafka {
  return new KafkaJS.Kafka({
    kafkaJS: { brokers, clientId, logLevel: KafkaJS.logLevel.WARN },
  });
}

// A batch is sent in one call and counts only when every delivery report succeeded; a failed call leaves the whole
// batch pending, and a reader's ledger absorbs any copy that did land.
export async function kafkaSink(
  kafka: KafkaJS.Kafka,
  topic = CLAIM_EVENTS_TOPIC,
): Promise<BrokerSink & { close: () => Promise<void> }> {
  const producer = kafka.producer({
    kafkaJS: { idempotent: true, acks: -1, allowAutoTopicCreation: false },
  });
  await producer.connect();
  return {
    broker: 'kafka',
    async send(batch: Envelope[]) {
      await producer.send({
        topic,
        messages: batch.map((event) => ({
          key: event.claimId,
          value: JSON.stringify(event),
          headers: { 'event-id': event.id },
        })),
      });
      return new Map(batch.map((event) => [event.id, 'delivered' as Delivery]));
    },
    close: () => producer.disconnect(),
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
