// The verdict history as one CSV file (spec 012 FR-1216, contracts/http-and-cli.md): a cursor inside one
// transaction, at the client's pace, on a pool of its own so pages and jobs never wait for an export.
import { once } from 'node:events';
import type { ServerResponse } from 'node:http';
import { PassThrough } from 'node:stream';
import type { FastifyReply, FastifyRequest } from 'fastify';
import postgres from 'postgres';
import { log } from '../log.js';
import { captureError } from '../observe.js';

const ROWS_PER_FETCH = 500;
const MAX_MS = 10 * 60_000; // an export runs at most 10 minutes (FR-1216)
// A client that takes nothing for this long is cut off, so a stalled reader frees the slot and the transaction.
const STALL_MS = 30_000;
const FETCH_TIMEOUT_MS = 60_000;
const IDLE_SECONDS = 20; // the export's connection closes this long after the last export ends
const HEADER = 'slug,deadline_at,outcome,decided_by,decided_at,corrected\n';

export type VerdictExport = {
  send: (request: FastifyRequest, reply: FastifyReply) => FastifyReply;
  running: () => number;
  close: () => Promise<void>;
};

// `maxMs` and `stallMs` are shortened by tests only.
export function createVerdictExport(opts: {
  url: string;
  maxConcurrent: number;
  maxMs?: number;
  stallMs?: number;
}): VerdictExport {
  // One connection per export allowed at once. A cursor lives in one transaction, which a transaction pooler pins.
  const sql = postgres(opts.url, {
    max: opts.maxConcurrent,
    idle_timeout: IDLE_SECONDS,
    prepare: false,
    onnotice: () => {},
  });
  const maxMs = opts.maxMs ?? MAX_MS;
  const stallMs = opts.stallMs ?? STALL_MS;
  // Each download until its response closes: it holds a slot, and shutdown ends it, even after its last fetch.
  const active = new Set<{ stop: AbortController; response: ServerResponse }>();

  function send(request: FastifyRequest, reply: FastifyReply): FastifyReply {
    if (active.size >= opts.maxConcurrent)
      return reply
        .code(429)
        .header('retry-after', '60')
        .type('text/plain; charset=utf-8')
        .send('An export is already running here: try again in a minute.\n');
    reply
      .header('cache-control', 'no-store')
      .type('text/csv; charset=utf-8')
      .header('content-disposition', 'attachment; filename="vaticeno-verdicts.csv"');
    if (request.method === 'HEAD') return reply.send(); // the GET's headers, no export
    const started = Date.now();
    const out = new PassThrough();
    const stop = new AbortController();
    const download = { stop, response: reply.raw };
    active.add(download);
    // The client leaving, the time limit, a stall or a shutdown ends the transaction at once.
    reply.raw.once('close', () => {
      active.delete(download);
      stop.abort(CLIENT_LEFT);
    });
    // Armed only while data waits on the client, never on the database. Node counts any byte the socket takes
    // as progress, so only a client that takes nothing is cut off.
    const waitOnClient = (on: boolean) => reply.raw.setTimeout(on ? stallMs : 0);
    reply.raw.on('timeout', () => {
      stop.abort(STALLED);
      reply.raw.destroy();
    });
    const timer = setTimeout(() => stop.abort(TIME_LIMIT), maxMs);
    let rows = 0;
    sql
      .begin('read only', async (tx) => {
        // One fetch stuck behind a lock ends here: the abort is only seen between fetches.
        await tx`select set_config('statement_timeout', ${String(FETCH_TIMEOUT_MS)}, true)`;
        out.write(HEADER);
        const cursor = tx<Row[]>`
          select c.slug, c.deadline_at, v.outcome, v.final_decided_by as decided_by,
            v.final_decided_at as decided_at, v.corrected
          from published_verdicts v join claims c on c.id = v.claim_id
          order by v.final_decided_at, v.claim_id`.cursor(ROWS_PER_FETCH);
        for await (const batch of cursor) {
          stop.signal.throwIfAborted();
          rows += batch.length;
          // At the client's pace: the next fetch waits until the reply has taken this one.
          if (!out.write(batch.map(csvLine).join(''))) {
            waitOnClient(true);
            await once(out, 'drain', { signal: stop.signal });
            waitOnClient(false);
          }
        }
      })
      .then(
        () => {
          waitOnClient(true); // the file's tail may still be queued for the client
          out.end();
        },
        (error: unknown) => {
          // Cut off, the file ends short: a client can tell it from a whole one by the missing last lines.
          out.destroy();
          const reason: unknown = stop.signal.aborted ? stop.signal.reason : null;
          if (reason === CLIENT_LEFT) return;
          if (reason instanceof Error)
            log('warn', 'verdict export cut off', {
              event: 'export.cut_off',
              reason: reason.message,
              rows,
            });
          else captureError(error, { event: 'export.failed' });
        },
      )
      .finally(() => {
        clearTimeout(timer);
        log('info', 'verdict export ended', {
          event: 'export.ended',
          rows,
          ms: Date.now() - started,
        });
      });
    return reply.send(out);
  }

  return {
    send,
    running: () => active.size,
    // The server's preClose: a download would otherwise hold the server open until the process is killed.
    close: async () => {
      for (const { stop, response } of active) {
        stop.abort(SHUTDOWN);
        response.destroy();
      }
      await sql.end({ timeout: 5 });
    },
  };
}

// Compared by identity, never by their wording.
const CLIENT_LEFT = new Error('client left');
const TIME_LIMIT = new Error('time limit');
const STALLED = new Error('client stalled');
const SHUTDOWN = new Error('server shutting down');

type Row = {
  slug: string;
  deadline_at: Date | null;
  outcome: string;
  decided_by: string;
  decided_at: Date | null;
  corrected: boolean;
};

function csvLine(row: Row): string {
  return (
    [
      row.slug,
      row.deadline_at?.toISOString() ?? '',
      row.outcome,
      row.decided_by,
      row.decided_at?.toISOString() ?? '',
      row.corrected ? 'true' : 'false',
    ]
      .map(csvField)
      .join(',') + '\n'
  );
}

// RFC 4180: a field with a comma, a quote or a line break is quoted, its quotes doubled.
function csvField(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}
