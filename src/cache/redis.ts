// The cache (spec 012 FR-1212, research R6): Redis when REDIS_URL is set, never a source of truth. Absent, down
// or slow, every helper answers as a miss and logs: a page then comes from the database, slower but correct.
import { createClient } from 'redis';
import { log } from '../log.js';

export type Cache = {
  enabled: boolean;
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds: number): Promise<void>;
  del(key: string): Promise<void>;
  // The count of `key` after adding one, the key living `ttlSeconds` from its first hit; null if the cache failed.
  hit(key: string, ttlSeconds: number): Promise<number | null>;
  close(): Promise<void>;
};

// UNRECONCILED: chosen, not measured; a local Redis answers in well under a millisecond.
const COMMAND_TIMEOUT_MS = 250;
const RECONNECT_MS = 5_000;

export const noCache: Cache = {
  enabled: false,
  get: async () => null,
  set: async () => {},
  del: async () => {},
  hit: async () => null,
  close: async () => {},
};

export function createCache(url: string | undefined): Cache {
  if (!url) return noCache;
  // Offline commands fail at once rather than queue, so a down cache never holds up a page. Reconnecting is ours,
  // on an unref'd timer: the client's own retry waits on a timer that would keep a command-line run alive.
  const client = createClient({
    url,
    disableOfflineQueue: true,
    socket: { connectTimeout: 2_000, reconnectStrategy: false },
  });
  let lastError = 0;
  const down = (error: unknown) => {
    // One line a minute while it stays down, not one per reconnect attempt.
    if (Date.now() - lastError < 60_000) return;
    lastError = Date.now();
    log('warn', 'cache unavailable; serving from the database', {
      event: 'cache.down',
      error: String(error),
    });
  };
  let closing = false;
  let retry: NodeJS.Timeout | undefined;
  const connect = () => {
    retry = undefined;
    if (closing || client.isOpen) return;
    client.connect().catch((error: unknown) => {
      down(error);
      reconnectLater();
    });
  };
  const reconnectLater = () => {
    if (closing || retry) return;
    retry = setTimeout(connect, RECONNECT_MS);
    retry.unref();
  };
  // A lost connection emits only 'error' when the client does not reconnect itself (measured, node-redis 6.4).
  client.on('error', (error: unknown) => {
    down(error);
    reconnectLater();
  });
  client.unref(); // before connect: it applies to each socket as it is made
  connect();

  const guarded = async <T>(
    name: string,
    run: () => Promise<T>,
  ): Promise<T | null> => {
    if (!client.isReady) return null;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        run(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('timed out')),
            COMMAND_TIMEOUT_MS,
          );
        }),
      ]);
    } catch (error) {
      log('warn', 'cache command failed', {
        event: 'cache.command_failed',
        command: name,
        error: String(error),
      });
      return null;
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    enabled: true,
    get: (key) => guarded('get', () => client.get(key)),
    set: async (key, value, ttlSeconds) => {
      await guarded('set', () => client.set(key, value, { EX: ttlSeconds }));
    },
    del: async (key) => {
      await guarded('del', () => client.del(key));
    },
    hit: (key, ttlSeconds) =>
      guarded('hit', async () => {
        const [count] = await client
          .multi()
          .incr(key)
          .expire(key, ttlSeconds, 'NX')
          .exec();
        return Number(count);
      }),
    close: async () => {
      closing = true;
      clearTimeout(retry);
      if (client.isOpen) await client.close();
    },
  };
}
