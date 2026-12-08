// The bot's memory moves from the `.state/` files into Postgres once (spec 012 FR-1224, contracts/http-and-cli.md).
import { sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { xToken } from '../db/schema.js';
import { OAUTH_TOKEN_PATH, readTokenFile, sealToken } from '../x/oauth.js';
import { DEFAULT_STATE_PATH, readIngestFile, writeTables } from './state.js';

const MEMORY_TABLES = sql.raw(
  'ingest_state, replied_mentions, reply_log, mention_stops, pending_quotes, x_token',
);

// Refuses when the tables already hold a memory: the files must never overwrite a newer one by accident.
// `replace`: after a rollback the files are the newer copy (data-model.md, "Rollback stays safe").
export async function importBotState(
  db: Db,
  opts: {
    key: Buffer;
    replace?: boolean;
    ingestPath?: string;
    tokenPath?: string;
  },
): Promise<{ ingest: boolean; token: boolean; replaced: boolean }> {
  const ingest = await readIngestFile(opts.ingestPath ?? DEFAULT_STATE_PATH);
  const token = await readTokenFile(opts.tokenPath ?? OAUTH_TOKEN_PATH);
  return db.transaction(async (tx) => {
    const [held] = await tx.execute<{ n: number }>(
      sql`select (select count(*) from ingest_state) + (select count(*) from x_token) as n`,
    );
    const hasMemory = Number(held?.n ?? 0) > 0;
    if (hasMemory && !opts.replace)
      throw new Error(
        'the bot memory tables already hold data; `--replace` overwrites them with the files',
      );
    if (opts.replace) await tx.execute(sql`truncate ${MEMORY_TABLES}`);
    if (ingest) await writeTables(tx, ingest);
    if (token)
      await tx.insert(xToken).values({
        id: 1,
        ...sealToken(token, opts.key),
        expiresAt: new Date(token.expires_at),
      });
    return { ingest: !!ingest, token: !!token, replaced: hasMemory };
  });
}
