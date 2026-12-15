// Prometheus metrics of a Node process (spec 012 T1237, contracts/http-and-cli.md "GET /metrics"): served on a
// listener of its own at METRICS_PORT, never the public port; unset (production) → no listener at all.
import { createServer, type Server } from 'node:http';
import {
  Counter,
  collectDefaultMetrics,
  Gauge,
  Histogram,
  Registry,
} from 'prom-client';
import { log } from '../log.js';

export const registry = new Registry();
collectDefaultMetrics({ register: registry, prefix: 'vaticeno_' });

const SECONDS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];

export const httpDuration = new Histogram({
  name: 'vaticeno_http_request_duration_seconds',
  help: 'Public page requests by route pattern, method and status',
  labelNames: ['route', 'method', 'status'],
  buckets: SECONDS,
  registers: [registry],
});

export const messagesProcessed = new Counter({
  name: 'vaticeno_messages_processed_total',
  help: 'Messages a reader or consumer handled, by outcome',
  labelNames: ['consumer', 'outcome'],
  registers: [registry],
});

export const messageDuration = new Histogram({
  name: 'vaticeno_message_processing_seconds',
  help: 'Time to handle one message',
  labelNames: ['consumer'],
  buckets: SECONDS,
  registers: [registry],
});

// Lag in time: from the event's observation to its reading. Lag in messages comes from the broker's exporter.
export const eventAge = new Histogram({
  name: 'vaticeno_event_age_seconds',
  help: 'Seconds from an event being observed to a reader handling it',
  labelNames: ['consumer'],
  buckets: [0.1, 0.5, 1, 5, 15, 60, 300, 900, 3600],
  registers: [registry],
});

export const eventsRejected = new Counter({
  name: 'vaticeno_events_rejected_total',
  help: 'Events a reader could not read, gap rows included (contracts/events.md)',
  labelNames: ['reader'],
  registers: [registry],
});

// Read on scrape only: a count per broker costs nothing between scrapes. A failed count keeps the last values, so
// one slow or failed query never takes every other series off the scrape.
export function undeliveredGauge(
  count: () => Promise<Record<string, number>>,
): Gauge {
  return new Gauge({
    name: 'vaticeno_publisher_undelivered',
    help: 'Events still pending per broker',
    labelNames: ['broker'],
    registers: [registry],
    async collect() {
      try {
        for (const [broker, n] of Object.entries(await count()))
          this.set({ broker }, n);
      } catch (error) {
        log('warn', 'undelivered count not read', {
          event: 'metrics.undelivered_failed',
          error: String(error),
        });
      }
    },
  });
}

export async function timeMessage<T>(
  consumer: string,
  handle: () => Promise<T>,
): Promise<T> {
  const stop = messageDuration.startTimer({ consumer });
  try {
    return await handle();
  } finally {
    stop();
  }
}

// `host`: the process's own LISTEN_HOST, so the droplet's loopback default holds for metrics too.
export function startMetricsServer(
  port: number | undefined,
  host = '127.0.0.1',
): Server | null {
  if (port === undefined) return null;
  const server = createServer((request, response) => {
    if (request.url !== '/metrics') {
      response.writeHead(404).end();
      return;
    }
    registry.metrics().then(
      (body) =>
        response.writeHead(200, { 'content-type': registry.contentType }).end(body),
      (error: unknown) => {
        log('error', 'metrics not collected', {
          event: 'metrics.collect_failed',
          error: String(error),
        });
        response.writeHead(500).end();
      },
    );
  });
  // A port already taken costs the metrics, never the process they describe.
  server.on('error', (error) =>
    log('error', 'metrics listener failed', {
      event: 'metrics.listen_failed',
      port,
      error: String(error),
    }),
  );
  server.listen(port, host, () =>
    log('info', 'metrics listening', { event: 'metrics.started', port }),
  );
  return server;
}
