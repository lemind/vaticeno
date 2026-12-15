// The repost consumer (spec 012 US5, contracts/events.md "Task queue"): one task per listed author's verdict,
// reposting that verdict under the daily verdict repost's conditions and caps. Attempts are counted in Postgres, never in the broker (research R12).
import { and, eq, sql } from 'drizzle-orm';
import type { ConfirmChannel, ConsumeMessage, Message } from 'amqplib';
import { z } from 'zod';
import type { Db } from '../db/client.js';
import { claims, processedEvents, taskAttempts } from '../db/schema.js';
import { type Envelope, EnvelopeSchema } from '../events/envelope.js';
import { FEED_POST, TASKS_EXCHANGE } from '../events/rabbit.js';
import { log } from '../log.js';
import { messagesProcessed, timeMessage } from '../observability/metrics.js';
import { alert, captureError, errorText } from '../observe.js';
import type { ContentDeps } from './pool-run.js';
import { runClaimVerdictRepost } from './verdict-run.js';

const READER = 'repost:v1';
export const MAX_ATTEMPTS = 5;

// Where a task goes. Production is deploy/rabbitmq/definitions.json; a test declares its own with short delays.
export type Topology = {
  tasksExchange: string;
  retryExchange: string;
  queue: string;
  deadKey: string; // on the tasks exchange
  delayKey: (attempt: number) => string; // on the retry exchange, attempt 1–4
};

export const FEED_POST_TOPOLOGY: Topology = {
  tasksExchange: TASKS_EXCHANGE,
  retryExchange: 'vaticeno.retry',
  queue: FEED_POST,
  deadKey: `${FEED_POST}.dead`,
  delayKey: (attempt) => `delay.${attempt}`,
};

// A test-only seam: `step` names the point a killed process would stop at; throwing there leaves the task unacked.
export type CrashHook = (
  step: 'started' | 'posted' | 'finished' | 'dead_lettered',
) => void;

export type RepostConsumerDeps = {
  db: Db;
  content: ContentDeps;
  topology?: Topology;
  now?: () => Date;
  crash?: CrashHook;
};

type Outcome =
  | { kind: 'finished'; result: string }
  | { kind: 'skipped'; reason: string }
  | { kind: 'waiting'; reason: string };

// `stop` takes no new task and waits for the one in hand, so a shutdown never closes the database under a post.
export async function startRepostConsumer(
  deps: RepostConsumerDeps,
  channel: ConfirmChannel,
): Promise<{ stop: () => Promise<void> }> {
  const topology = deps.topology ?? FEED_POST_TOPOLOGY;
  await channel.prefetch(1);
  let inHand = Promise.resolve();
  const { consumerTag } = await channel.consume(topology.queue, (message) => {
    if (!message) {
      // The broker cancelled the consumer (its queue deleted): closing the channel ends the process for a restart.
      log('warn', 'repost consumer cancelled by the broker', {
        event: 'repost.cancelled',
      });
      void channel.close().catch((error: unknown) =>
        log('warn', 'repost channel not closed', {
          event: 'repost.close_failed',
          error: String(error),
        }),
      );
      return;
    }
    inHand = timeMessage(topology.queue, () =>
      handleRepostTask(deps, channel, message),
    ).then(
      () =>
        void messagesProcessed.inc({ consumer: topology.queue, outcome: 'handled' }),
      (error: unknown) => {
        messagesProcessed.inc({ consumer: topology.queue, outcome: 'crashed' });
        // A crash mid-task: the broker redelivers it; its delivery limit sends it through the delays.
        captureError(error, { event: 'repost.task_crashed' });
        try {
          channel.nack(message, false, true);
        } catch (nackError) {
          // The channel is gone: the broker requeues every unacked task by itself.
          log('warn', 'repost task not nacked', {
            event: 'repost.nack_failed',
            error: String(nackError),
          });
        }
      },
    );
  });
  return {
    stop: async () => {
      // A channel already lost has no consumer to cancel.
      await channel.cancel(consumerTag).catch((error: unknown) =>
        log('warn', 'repost consumer not cancelled', {
          event: 'repost.cancel_failed',
          error: String(error),
        }),
      );
      await inHand;
    },
  };
}

export async function handleRepostTask(
  deps: RepostConsumerDeps,
  channel: ConfirmChannel,
  message: ConsumeMessage,
): Promise<void> {
  const topology = deps.topology ?? FEED_POST_TOPOLOGY;
  const taskId = String(message.properties.messageId ?? '');
  const task = parseTask(message.content);
  if (!task || task.id !== taskId) {
    log('error', 'repost task unreadable; dead-lettered', {
      event: 'repost.task_rejected',
      task_id: taskId,
    });
    await deadLetter(deps, channel, message, topology, taskId);
    return;
  }
  // First the ledger: a finished task is acked at once and never counted, however often it is redelivered.
  if (await finished(deps.db, task.id)) {
    channel.ack(message);
    return;
  }
  const attempts = await raiseAttempts(deps.db, task.id);
  if (attempts > MAX_ATTEMPTS) {
    await deadLetter(deps, channel, message, topology, task.id); // earlier deliveries all crashed
    return;
  }
  deps.crash?.('started');
  let outcome: Outcome;
  try {
    outcome = await runTask(deps, task);
  } catch (error) {
    await deps.db
      .update(taskAttempts)
      .set({ lastError: errorText(error).slice(0, 200) })
      .where(eq(taskAttempts.taskId, task.id));
    captureError(error, { event: 'repost.task_failed', task_id: task.id, attempts });
    if (attempts < MAX_ATTEMPTS) return retry(channel, message, topology, attempts);
    alert('repost.task_dead', { task_id: task.id, attempts });
    await deadLetter(deps, channel, message, topology, task.id);
    return;
  }
  if (outcome.kind === 'finished' && outcome.result === 'posted')
    deps.crash?.('posted');
  if (outcome.kind === 'waiting') {
    if (attempts < MAX_ATTEMPTS) return retry(channel, message, topology, attempts);
    // Never a dead letter: the daily verdict run picks the claim up once its reply is out.
    outcome = { kind: 'skipped', reason: outcome.reason };
  }
  await finish(deps, task, outcome);
  deps.crash?.('finished');
  channel.ack(message);
}

function parseTask(content: Buffer): Envelope | null {
  try {
    const parsed = EnvelopeSchema.safeParse(JSON.parse(content.toString('utf8')));
    return parsed.success && parsed.data.type === 'claim.judged'
      ? parsed.data
      : null;
  } catch {
    return null; // not JSON: dead-lettered by the caller, read by hand
  }
}

async function finished(db: Db, taskId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: processedEvents.eventId })
    .from(processedEvents)
    .where(
      and(eq(processedEvents.reader, READER), eq(processedEvents.eventId, taskId)),
    );
  return !!row;
}

// Its own statement, before any work, so a delivery that crashes still counts.
async function raiseAttempts(db: Db, taskId: string): Promise<number> {
  const [row] = await db
    .insert(taskAttempts)
    .values({ taskId, queue: FEED_POST, attempts: 1 })
    .onConflictDoUpdate({
      target: taskAttempts.taskId,
      set: { attempts: sql`${taskAttempts.attempts} + 1` },
    })
    .returning({ attempts: taskAttempts.attempts });
  return row!.attempts;
}

// The task reposts its own claim, under every condition and cap of the daily run, re-checked now (T1256i).
async function runTask(deps: RepostConsumerDeps, task: Envelope): Promise<Outcome> {
  const [claim] = await deps.db
    .select({
      replyAt: claims.verdictReplyAt,
      replyId: claims.verdictReplyTweetId,
      withheld: claims.verdictWithheld,
    })
    .from(claims)
    .where(eq(claims.id, task.claimId));
  if (!claim) return { kind: 'skipped', reason: 'no claim' };
  if (claim.withheld) return { kind: 'skipped', reason: 'reply withheld by STOP' };
  if (!claim.replyAt) return { kind: 'waiting', reason: 'reply not posted' };
  // Marked with no post id: the reply is being sent now, or its send was uncertain (INIT_SPEC §6.7). Waited on;
  // still so after the last delay, it was uncertain.
  if (!claim.replyId) return { kind: 'waiting', reason: 'reply uncertain' };
  const result = await runClaimVerdictRepost(
    deps.content,
    deps.now?.() ?? new Date(),
    task.claimId,
  );
  if (result.done === 'not_eligible')
    return { kind: 'skipped', reason: result.reason };
  // One try, as the daily run: X may have seen the post (INIT_SPEC §6.7).
  if (result.done === 'failed')
    return {
      kind: 'skipped',
      reason: `repost failed: ${result.error}`.slice(0, 190),
    };
  return { kind: 'finished', result: result.done };
}

// The record that the task is done: the ledger row, and why when it was skipped.
async function finish(deps: RepostConsumerDeps, task: Envelope, outcome: Outcome) {
  await deps.db.transaction(async (tx) => {
    await tx
      .insert(processedEvents)
      .values({
        reader: READER,
        eventId: task.id,
        claimId: task.claimId,
        seq: task.seq,
      })
      .onConflictDoNothing();
    if (outcome.kind === 'skipped')
      await tx
        .update(taskAttempts)
        .set({ lastError: `skipped: ${outcome.reason}` })
        .where(eq(taskAttempts.taskId, task.id));
  });
  log('info', 'repost task done', {
    event: 'repost.task_done',
    task_id: task.id,
    result:
      outcome.kind === 'skipped'
        ? `skipped: ${outcome.reason}`
        : outcome.kind === 'finished'
          ? outcome.result
          : `waiting: ${outcome.reason}`,
  });
}

// A copy to the delay queue of this attempt, confirmed, then the ack.
async function retry(
  channel: ConfirmChannel,
  message: ConsumeMessage,
  topology: Topology,
  attempts: number,
): Promise<void> {
  await publishConfirmed(
    channel,
    topology.retryExchange,
    topology.delayKey(attempts),
    message,
  );
  channel.ack(message);
}

// `dead_at` first (only if unset), then the dead queue, then the ack: a crash between them leaves a second copy at
// most, and still one record.
async function deadLetter(
  deps: RepostConsumerDeps,
  channel: ConfirmChannel,
  message: ConsumeMessage,
  topology: Topology,
  taskId: string,
): Promise<void> {
  if (z.uuid().safeParse(taskId).success)
    await deps.db
      .insert(taskAttempts)
      .values({ taskId, queue: FEED_POST, attempts: 0, deadAt: new Date() })
      .onConflictDoUpdate({
        target: taskAttempts.taskId,
        set: { deadAt: sql`coalesce(${taskAttempts.deadAt}, excluded.dead_at)` },
      });
  await publishConfirmed(channel, topology.tasksExchange, topology.deadKey, message);
  deps.crash?.('dead_lettered');
  channel.ack(message);
}

// Persistent and `mandatory`: an unroutable copy throws before the ack, so the original is never lost.
async function publishConfirmed(
  channel: ConfirmChannel,
  exchange: string,
  routingKey: string,
  message: ConsumeMessage,
): Promise<void> {
  let returned = false;
  const onReturn = (back: Message) => {
    if (back.properties.messageId === message.properties.messageId) returned = true;
  };
  channel.on('return', onReturn);
  try {
    channel.publish(exchange, routingKey, message.content, {
      persistent: true,
      mandatory: true,
      messageId: message.properties.messageId,
      contentType: 'application/json',
    });
    await channel.waitForConfirms();
  } finally {
    channel.off('return', onReturn);
  }
  if (returned) throw new Error(`task unroutable to ${exchange}/${routingKey}`);
}
