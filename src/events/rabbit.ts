// The task queue's client (specs/012-capacity-and-scaling/contracts/events.md, "Task queue"): a confirm channel,
// persistent `mandatory` messages; a returned (unroutable) message is an error, never a delivery.
import amqp, { type ConfirmChannel, type Message } from 'amqplib';
import { log } from '../log.js';
import type { Envelope } from './envelope.js';
import type { BrokerSink, Delivery } from './publisher.js';

export const TASKS_EXCHANGE = 'vaticeno.tasks';
export const FEED_POST = 'feed.post';

export type Rabbit = {
  channel: ConfirmChannel;
  closed: Promise<void>; // settles when the channel or the connection ends, asked for or not
  close: () => Promise<void>;
};

// A lost connection is logged, never an uncaught 'error' event: the caller sees `closed` settle and reconnects
// or exits, and the other broker's loop in the same process keeps running (SC-1202).
export async function connectRabbit(url: string): Promise<Rabbit> {
  const lost = (error: unknown) =>
    log('warn', 'rabbitmq connection error', {
      event: 'events.rabbit_error',
      error: String(error),
    });
  const connection = await amqp.connect(url);
  connection.on('error', lost);
  let channel: ConfirmChannel;
  try {
    channel = await connection.createConfirmChannel();
  } catch (error) {
    await connection.close().catch(lost);
    throw error;
  }
  channel.on('error', lost);
  // The broker may close the channel alone (an unknown exchange, an ack timeout); that ends this handle too.
  const closed = new Promise<void>((resolve) => {
    connection.once('close', resolve);
    channel.once('close', resolve);
  });
  let closing = false;
  return {
    channel,
    closed,
    close: async () => {
      if (closing) return closed;
      closing = true;
      await channel.close().catch(lost); // already closed with the connection
      await connection.close().catch(lost);
    },
  };
}

// Only a listed author's verdict is a task (a repost to try); every other event is `not_applicable` here. A
// backfilled verdict is history, not news: it never becomes a task.
export function isFeedTask(event: Envelope, listed: ReadonlySet<string>): boolean {
  return (
    event.type === 'claim.judged' &&
    event.facts.backfilled !== true &&
    listed.has(String(event.facts.authorXUserId ?? ''))
  );
}

// The publisher's RabbitMQ sink: connects on first use and again after a lost channel or connection, so a broker
// that is down at start or restarts is only a failed pass, backed off like any other.
export function reconnectingRabbitSink(
  url: string,
  listed: ReadonlySet<string>,
): BrokerSink & { close: () => Promise<void> } {
  let rabbit: Rabbit | null = null;
  return {
    broker: 'rabbitmq',
    async send(batch) {
      if (!rabbit) {
        const fresh = await connectRabbit(url);
        void fresh.closed.then(async () => {
          if (rabbit === fresh) rabbit = null;
          await fresh.close(); // a channel closed alone leaves its connection open
        });
        rabbit = fresh;
      }
      return rabbitSink(rabbit.channel, listed).send(batch);
    },
    close: async () => {
      await rabbit?.close();
    },
  };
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
