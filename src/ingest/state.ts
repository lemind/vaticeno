import { asc, desc, eq, inArray, notInArray, sql } from 'drizzle-orm';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';
import type { Db, Tx } from '../db/client.js';
import {
  ingestState,
  mentionStops,
  pendingQuotes,
  repliedMentions,
  replyLog,
} from '../db/schema.js';
import { alert } from '../observe.js';

// The bot's memory (INIT_SPEC §3, spec 012 FR-1224) in Postgres; `.state/ingest.json` is its rollback mirror.
const IngestStateSchema = z.object({
  mentions_since_id: z.string().optional(),
  last_successful_poll_at: z.string().optional(),
  // §6.1: never reply twice. The last REPLIED_IDS_READ are read back; the table keeps every one.
  replied_tweet_ids: z.array(z.string()).default([]),
  // Sent replies from the last 24h, for the §6.1 rate caps.
  reply_log: z
    .array(z.object({ author_id: z.string(), at: z.string() }))
    .default([]),
  // The mention that failed on the last poll(s), so one that always fails is skipped instead of blocking the rest.
  // `next_at` is absent in state written before the retry ladder shipped: an absent one means "try now".
  failing: z
    .object({
      tweet_id: z.string(),
      attempts: z.number(),
      next_at: z.string().optional(),
    })
    .optional(),
  // Who said STOP, and in which conversation: X tags us on their every later reply there, which must not undo it.
  stopped_in: z.record(z.string(), z.string()).default({}),
  // `quote` mentions whose quote couldn't be fetched yet: retried on a ladder (src/bot/mentions.ts).
  pending_quotes: z
    .array(
      z.object({
        tweet_id: z.string(),
        author_id: z.string(),
        attempts: z.number(),
        next_at: z.string(),
        topic: z.string().optional(),
        conversation_id: z.string().optional(),
      }),
    )
    .default([]),
});

export type IngestState = z.infer<typeof IngestStateSchema>;

export const DEFAULT_STATE_PATH = '.state/ingest.json';
const REPLIED_IDS_READ = 1000; // as many as the file kept (src/bot/mentions.ts REPLIED_IDS_KEPT)

// A file the tables have not seen stops the poll rather than answer mentions again: never imported (no row), or
// polled by an older release after a rollback (a later poll time). docs/server.md says which import to run.
export async function readIngestState(
  db: Db,
  path = DEFAULT_STATE_PATH,
): Promise<IngestState> {
  const state = await db.transaction(readTables);
  const file = await readMirror(path, state !== null);
  if (!state && file)
    throw new Error(
      `the bot's memory is still only in ${path}: run \`npm run state:import\` (docs/server.md)`,
    );
  if (state && file && pollTime(file) > pollTime(state))
    throw new Error(
      `${path} is newer than the database (a rollback ran): run \`npm run state:import -- --replace\``,
    );
  return state ?? IngestStateSchema.parse({});
}

// Once the tables hold the memory, an unreadable mirror alerts and is skipped: the backup never stops the bot.
async function readMirror(path: string, hasTables: boolean) {
  try {
    return await readIngestFile(path);
  } catch (error) {
    if (!hasTables) throw error;
    alert('state.mirror_unreadable', { path, error: String(error) });
    return null;
  }
}

const pollTime = (state: IngestState) =>
  state.last_successful_poll_at ? Date.parse(state.last_successful_poll_at) : 0;

async function readTables(tx: Tx): Promise<IngestState | null> {
  const [row] = await tx.select().from(ingestState).where(eq(ingestState.id, 1));
  if (!row) return null;
  const replied = await tx
    .select({ tweetId: repliedMentions.tweetId })
    .from(repliedMentions)
    .orderBy(desc(repliedMentions.pos))
    .limit(REPLIED_IDS_READ);
  const log = await tx.select().from(replyLog).orderBy(asc(replyLog.id));
  const stops = await tx.select().from(mentionStops);
  const quotes = await tx
    .select()
    .from(pendingQuotes)
    .orderBy(asc(pendingQuotes.pos));
  return IngestStateSchema.parse({
    mentions_since_id: row.mentionsSinceId ?? undefined,
    last_successful_poll_at: row.lastSuccessfulPollAt?.toISOString(),
    replied_tweet_ids: replied.map((r) => r.tweetId).reverse(),
    reply_log: log.map((e) => ({
      author_id: e.authorXUserId,
      at: e.at.toISOString(),
    })),
    failing:
      row.failingTweetId && row.failingAttempts
        ? {
            tweet_id: row.failingTweetId,
            attempts: row.failingAttempts,
            next_at: row.failingNextAt?.toISOString(),
          }
        : undefined,
    stopped_in: Object.fromEntries(
      stops.map((s) => [s.authorXUserId, s.conversationId]),
    ),
    pending_quotes: quotes.map((q) => ({
      tweet_id: q.tweetId,
      author_id: q.authorXUserId,
      attempts: q.attempts,
      next_at: q.nextAt.toISOString(),
      topic: q.quoteTopic ?? undefined,
      conversation_id: q.conversationId ?? undefined,
    })),
  });
}

// The whole memory in one transaction, then the mirror. Replied ids are only added: a trimmed one stays answered.
// The mirror is a backup: a failed write alerts and never undoes or blocks what the database holds.
export async function writeIngestState(
  db: Db,
  state: IngestState,
  path = DEFAULT_STATE_PATH,
): Promise<void> {
  await db.transaction((tx) => writeTables(tx, state));
  try {
    await writeIngestFile(state, path);
  } catch (error) {
    alert('state.mirror_failed', { path, error: String(error) });
  }
}

// A reply that provably never left (PostNotSent) is no longer answered: the mention is tried again.
export async function forgetReplied(
  db: Db,
  state: IngestState,
  tweetId: string,
  path = DEFAULT_STATE_PATH,
): Promise<void> {
  state.replied_tweet_ids = state.replied_tweet_ids.filter((id) => id !== tweetId);
  await db.delete(repliedMentions).where(eq(repliedMentions.tweetId, tweetId));
  await writeIngestState(db, state, path);
}

export async function writeTables(tx: Tx, state: IngestState): Promise<void> {
  const cursor = {
    mentionsSinceId: state.mentions_since_id ?? null,
    lastSuccessfulPollAt: date(state.last_successful_poll_at),
    failingTweetId: state.failing?.tweet_id ?? null,
    failingAttempts: state.failing?.attempts ?? null,
    failingNextAt: date(state.failing?.next_at),
    updatedAt: new Date(),
  };
  await tx
    .insert(ingestState)
    .values({ id: 1, ...cursor })
    .onConflictDoUpdate({ target: ingestState.id, set: cursor });

  const ids = [...new Set(state.replied_tweet_ids)];
  if (ids.length > 0) {
    const known = await tx
      .select({ tweetId: repliedMentions.tweetId })
      .from(repliedMentions)
      .where(inArray(repliedMentions.tweetId, ids));
    const seen = new Set(known.map((r) => r.tweetId));
    const fresh = ids.filter((id) => !seen.has(id));
    if (fresh.length > 0)
      await tx
        .insert(repliedMentions)
        .values(fresh.map((tweetId) => ({ tweetId })))
        .onConflictDoNothing();
  }

  await tx.delete(replyLog);
  if (state.reply_log.length > 0)
    await tx.insert(replyLog).values(
      state.reply_log.map((e) => ({
        authorXUserId: e.author_id,
        at: new Date(e.at),
      })),
    );

  const stops = Object.entries(state.stopped_in);
  if (stops.length === 0) await tx.delete(mentionStops);
  else {
    await tx.delete(mentionStops).where(
      notInArray(
        mentionStops.authorXUserId,
        stops.map(([author]) => author),
      ),
    );
    await tx
      .insert(mentionStops)
      .values(
        stops.map(([authorXUserId, conversationId]) => ({
          authorXUserId,
          conversationId,
        })),
      )
      .onConflictDoUpdate({
        target: mentionStops.authorXUserId,
        set: {
          conversationId: sql`excluded.conversation_id`,
          // A STOP said again in the same conversation keeps its first time.
          stoppedAt: sql`case when ${mentionStops.conversationId} = excluded.conversation_id then ${mentionStops.stoppedAt} else now() end`,
        },
      });
  }

  // One row per mention: a mention routed again after a reply that never left may have queued its quote twice.
  const quotes = [
    ...new Map(state.pending_quotes.map((q) => [q.tweet_id, q])).values(),
  ];
  await tx.delete(pendingQuotes);
  if (quotes.length > 0)
    await tx.insert(pendingQuotes).values(
      quotes.map((q) => ({
        tweetId: q.tweet_id,
        authorXUserId: q.author_id,
        attempts: q.attempts,
        nextAt: new Date(q.next_at),
        quoteTopic: q.topic ?? null,
        conversationId: q.conversation_id ?? null,
      })),
    );
}

const date = (iso: string | undefined) => (iso ? new Date(iso) : null);

// The file in the format the release before spec 012 reads; null when there is none.
export async function readIngestFile(path: string): Promise<IngestState | null> {
  try {
    return IngestStateSchema.parse(JSON.parse(await readFile(path, 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function writeIngestFile(state: IngestState, path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmpPath = `${path}.tmp`;
  await writeFile(tmpPath, JSON.stringify(state, null, 2) + '\n');
  await rename(tmpPath, path); // atomic swap: a crash never leaves a half-written cursor
}
