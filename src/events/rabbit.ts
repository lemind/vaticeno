// The task queue's client (specs/012-capacity-and-scaling/contracts/events.md, "Task queue"): a confirm channel,
// persistent `mandatory` messages; a returned (unroutable) message is an error, never a delivery.
import amqp, { type ConfirmChannel, type Message } from 'amqplib';
import { log } from '../log.js';
import type { Envelope } from './envelope.js';
import type { BrokerSink, Delivery } from './publisher.js';

export const TASKS_EXCHANGE = 'vaticeno.tasks';
export const FEED_POST = 'feed.post';

export async function connectRabbit(
  url: string,
): Promise<{ channel: ConfirmChannel; close: () => Promise<void> }> {
  const connection = await amqp.connect(url);
  const channel = await connection.createConfirmChannel();
  return {
    channel,
    close: async () => {
      await channel.close();
      await connection.close();
    },
  };
}

// Only a listed author's verdict is a task (a repost to try); every other event is `not_applicable` here.
export function isFeedTask(event: Envelope, listed: ReadonlySet<string>): boolean {
  return (
    event.type === 'claim.judged' &&
    listed.has(String(event.facts.authorXUserId ?? ''))
  );
}

export function rabbitSink(
  channel: ConfirmChannel,
  listed: ReadonlySet<string>,
): BrokerSink {
  return {
    broker: 'rabbitmq',
    async send(batch) {
      const done = new Map<string, Delivery>();
      const sent: string[] = [];
      const returned = new Set<string>();
      // RabbitMQ sends basic.return before the ack of the same message, so every return is seen by the time
      // the confirms resolve.
      const onReturn = (message: Message) => {
        const id = String(message.properties.messageId);
        returned.add(id);
        log('error', 'task returned unroutable; stays pending', {
          event: 'events.task_returned',
          event_id: id,
        });
      };
      channel.on('return', onReturn);
      try {
        for (const event of batch) {
          if (!isFeedTask(event, listed)) {
            done.set(event.id, 'not_applicable');
            continue;
          }
          channel.publish(
            TASKS_EXCHANGE,
            FEED_POST,
            Buffer.from(JSON.stringify(event)),
            {
              persistent: true,
              mandatory: true,
              messageId: event.id,
              contentType: 'application/json',
            },
          );
          sent.push(event.id);
        }
        if (sent.length > 0) await channel.waitForConfirms();
      } finally {
        channel.off('return', onReturn);
      }
      for (const id of sent) if (!returned.has(id)) done.set(id, 'delivered');
      return done;
    },
  };
}
