// The per-address limit on every public route (spec 012 FR-1213, research R6): a fixed one-minute window, counted
// in the cache when it is up, otherwise in this process's memory, so the limit always applies.
import type { FastifyInstance } from 'fastify';
import { log } from '../log.js';
import type { Cache } from './redis.js';

const WINDOW_MS = 60_000;

export function addRateLimit(
  app: FastifyInstance,
  cache: Cache,
  perMinute: number,
  now: () => number = Date.now,
): void {
  // The in-process count: this window's addresses only, cleared when the window turns.
  let localWindow = -1;
  const local = new Map<string, number>();
  let degraded = false;

  app.addHook('onRequest', async (request, reply) => {
    const at = now();
    const window = Math.floor(at / WINDOW_MS);
    const address = request.ip;
    let count = cache.enabled
      ? await cache.hit(`rate:${address}:${window}`, WINDOW_MS / 1000)
      : null;
    if (count === null) {
      if (cache.enabled && !degraded)
        log('warn', 'rate limit counted per process while the cache is down', {
          event: 'rate_limit.local',
        });
      degraded = cache.enabled;
      if (window !== localWindow) {
        localWindow = window;
        local.clear();
      }
      count = (local.get(address) ?? 0) + 1;
      local.set(address, count);
    } else degraded = false;
    if (count <= perMinute) return;
    const retryAfter = Math.ceil(((window + 1) * WINDOW_MS - at) / 1000);
    return reply
      .code(429)
      .header('retry-after', String(retryAfter))
      .type('text/plain; charset=utf-8')
      .send('Too many requests');
  });
}
