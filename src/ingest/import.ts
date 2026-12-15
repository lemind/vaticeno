// The bot's memory moves from the `.state/` files into Postgres once (spec 012 FR-1224, contracts/http-and-cli.md).
import { sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { OAUTH_TOKEN_PATH, readTokenFile, writeTokenRow } from '../x/oauth.js';
import { DEFAULT_STATE_PATH, readIngestFile, writeTables } from './state.js';

type Outcome = 'imported' | 'replaced' | 'kept' | 'no file';

// Each file goes into its own tables, and only when they are empty: a memory already there is kept, never
// overwritten by accident. `replace`: after a rollback the files are the newer copy (data-model.md). A missing
// file changes nothing, even with `replace`.
export async function importBotState(
  db: Db,
  opts: {
    key: Buffer;
    replace?: boolean;
    ingestPath?: string;
    tokenPath?: string;
  },
): Promise<{ ingest: Outcome; token: Outcome }> {
  const ingest = await readIngestFile(opts.ingestPath ?? DEFAULT_STATE_PATH);
  const token = await readTokenFile(opts.tokenPath ?? OAUTH_TOKEN_PATH);
  return db.transaction(async (tx) => {
    const [held] = await tx.execute<{ ingest: boolean; token: boolean }>(
      sql`select exists (select from ingest_state) as ingest, exists (select from x_token) as token`,
    );
    const outcome = (file: unknown, hasData: boolean | undefined): Outcome =>
      !file ? 'no file' : !hasData ? 'imported' : opts.replace ? 'replaced' : 'kept';
    const result = {
      ingest: outcome(ingest, held?.ingest),
      token: outcome(token, held?.token),
    };
    if (ingest && result.ingest !== 'kept') {
      await tx.execute(
        sql`truncate ingest_state, replied_mentions, reply_log, mention_stops, pending_quotes`,
      );
      await writeTables(tx, ingest);
    }
    if (token && result.token !== 'kept') await writeTokenRow(tx, token, opts.key);
    return result;
  });
}
