// Public, read-only web server (contracts/http.md): claim pages, the wager page, author pages, health. No
// admin routes, and nothing that moves money: the wager page's script talks to the visitor's own wallet.
// `npm run dev` starts it; tests build it with `buildServer` and use `inject`.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import Fastify, { type FastifyReply } from 'fastify';
import { type CoreConfig, loadCoreConfig } from '../config.js';
import { buildBotDeps } from '../bot/wire.js';
import { buildDeps } from '../deps.js';
import { authorPageKey, cachedPage, claimPageKey } from '../cache/page-cache.js';
import { addRateLimit } from '../cache/rate-limit.js';
import { type Cache, noCache, sharedCache } from '../cache/redis.js';
import { closeDb, type Db, getDb, getLockSql } from '../db/client.js';
import { startScheduler } from '../jobs/scheduler.js';
import { createFileSourceReader } from '../lifecycle/source-reader.js';
import { log } from '../log.js';
import { captureError, flush, initObservability } from '../observe.js';
import { resolverHealth } from '../resolve/resolver.js';
import { homePage } from './home-page.js';
import { authorPage } from './author-page.js';
import { claimPage } from './claim-page.js';
import { html, layout } from './html.js';
import { type WagerNetwork, wagerNetworks } from '../wager/networks.js';
import { wagerPage } from './wager-page.js';
import { httpDuration, startMetricsServer } from './metrics.js';
import { createVerdictExport, type VerdictExport } from './export.js';

// The wager page's one script and the encoder it imports, read once at start (003 FR-045).
const SCRIPTS = {
  '/assets/wallet.js': readFileSync(new URL('./wallet.js', import.meta.url), 'utf8'),
  '/assets/wallet-abi.js': readFileSync(
    new URL('./wallet-abi.js', import.meta.url),
    'utf8',
  ),
};

// The owner's logo and icons (src/web/assets/). The tab icon is mark.svg, the favicon with a light seal
// in dark mode; /favicon.ico is a PNG, which every browser accepts at that path.
const asset = (name: string) =>
  readFileSync(new URL(`./assets/${name}`, import.meta.url));
const IMAGES: Record<string, [Buffer, string]> = {
  '/favicon.svg': [asset('mark.svg'), 'image/svg+xml'],
  '/favicon.ico': [asset('favicon-32.png'), 'image/png'],
  '/apple-touch-icon.png': [asset('apple-touch-icon.png'), 'image/png'],
  '/assets/logo.png': [asset('logo.png'), 'image/png'],
};

export function buildServer(deps: {
  db: Db;
  now?: () => Date;
  botHandle?: string;
  wager?: WagerNetwork[];
  analyticsToken?: string;
  cache?: Cache; // pages cached 30 s; none → every page from the database
  rateLimitPerMinute?: number; // none → no limit (tests)
  trustedProxies?: string[]; // sockets whose forwarded address is believed; never blanket trust
  verdictExport?: VerdictExport; // none → no /verdicts.csv (tests that do not need it)
}) {
  const now = deps.now ?? (() => new Date());
  const cache = deps.cache ?? noCache;
  const proxies = deps.trustedProxies ?? [];
  const app = Fastify({
    logger: false,
    trustProxy: proxies.length > 0 ? proxies : false,
  });
  if (deps.rateLimitPerMinute) addRateLimit(app, cache, deps.rateLimitPerMinute);
  // By route pattern, never the raw URL: one series per route, whatever slugs are asked for.
  app.addHook('onResponse', async (request, reply) => {
    httpDuration.observe(
      {
        route: request.routeOptions.url ?? 'unmatched',
        method: request.method,
        status: String(reply.statusCode),
      },
      reply.elapsedTime / 1000,
    );
  });

  // Aggregate, cookie-free traffic counts on every public page, and a line saying so (spec 005 FR-001, FR-002a).
  // The status page is another service and never carries it.
  if (deps.analyticsToken) {
    const beacon = `<script defer src="https://static.cloudflareinsights.com/beacon.min.js" data-cf-beacon='{"token": "${deps.analyticsToken}"}'></script>`;
    const note =
      '<p class="privacy">Traffic is counted by Cloudflare Web Analytics: cookie-free, aggregate, never joined to an account, a wallet or a prediction.</p>';
    app.addHook('onSend', async (_request, reply, payload) => {
      const type = String(reply.getHeader('content-type') ?? '');
      if (!type.startsWith('text/html') || typeof payload !== 'string')
        return payload;
      return payload
        .replace('</head>', `${beacon}</head>`)
        .replace('</main>', `${note}</main>`);
    });
  }

  // The public front page: health, version and the counts. Nothing operational (003 FR-004).
  app.get('/', async (_request, reply) =>
    reply
      .type('text/html; charset=utf-8')
      .send(await homePage(deps.db, now(), deps.botHandle)),
  );

  // Cached under the claim row's version: a write to the claim row is fresh on the next request (spec 012 FR-1212).
  app.get<{ Params: { slug: string } }>('/claim/:slug', async (request, reply) => {
    const { slug } = request.params;
    const key = cache.enabled
      ? await claimPageKey(deps.db, slug)
      : `page:claim:${slug}`;
    if (key === null) return notFound(reply); // no such claim: one query, not two
    const { page, cache: from } = await cachedPage(cache, key, () =>
      claimPage(deps.db, slug, now()),
    );
    return page
      ? reply.header('x-cache', from).type('text/html; charset=utf-8').send(page)
      : notFound(reply);
  });

  // No caching: the page carries the claim's open authorization only while acceptance is open (003 FR-046).
  app.get<{ Params: { slug: string }; Querystring: { network?: string } }>(
    '/claim/:slug/wager',
    async (request, reply) => {
      const page = await wagerPage(
        deps.db,
        request.params.slug,
        now(),
        deps.wager ?? [],
        request.query.network || undefined,
      );
      return page
        ? reply
            .header('cache-control', 'no-store')
            .type('text/html; charset=utf-8')
            .send(page)
        : notFound(reply);
    },
  );

  // Links to /c/ are already published: they move for good (003 FR-040).
  app.get<{ Params: { slug: string } }>('/c/:slug', async (request, reply) =>
    reply.redirect(`/claim/${encodeURIComponent(request.params.slug)}`, 308),
  );

  for (const [path, file] of Object.entries(SCRIPTS)) {
    app.get(path, async (_request, reply) =>
      reply
        .header('cache-control', 'public, max-age=300')
        .type('text/javascript; charset=utf-8')
        .send(file),
    );
  }

  for (const [path, [file, type]] of Object.entries(IMAGES)) {
    app.get(path, async (_request, reply) =>
      reply.header('cache-control', 'public, max-age=86400').type(type).send(file),
    );
  }

  app.get<{ Params: { id: string } }>('/u/:id', async (request, reply) => {
    const { id } = request.params;
    if (!/^\d{1,20}$/.test(id)) return notFound(reply);
    const { page, cache: from } = await cachedPage(cache, authorPageKey(id), () =>
      authorPage(deps.db, id),
    );
    return page
      ? reply.header('x-cache', from).type('text/html; charset=utf-8').send(page)
      : notFound(reply);
  });

  // The whole verdict history as one file, streamed at the client's pace (spec 012 FR-1216).
  const verdictExport = deps.verdictExport;
  if (verdictExport) {
    // HEAD answers from the headers alone: Fastify's automatic one would run a whole export and drop the body.
    app.get('/verdicts.csv', { exposeHeadRoute: false }, async (request, reply) =>
      verdictExport.send(request, reply),
    );
    app.head('/verdicts.csv', async (_request, reply) =>
      reply
        .header('cache-control', 'no-store')
        .type('text/csv; charset=utf-8')
        .send(),
    );
  }

  app.get('/healthz', async (_request, reply) => {
    try {
      return { ok: true, db: 'up', ...(await resolverHealth(deps.db, now())) };
    } catch (error) {
      captureError(error, { event: 'healthz.db_down' });
      return reply.code(503).send({ ok: false, db: 'down' });
    }
  });

  app.setNotFoundHandler((_request, reply) => notFound(reply));
  app.setErrorHandler((error, request, reply) => {
    captureError(error, { event: 'web.error', url: request.url });
    return reply
      .code(500)
      .type('text/html; charset=utf-8')
      .send(layout('Error', html`<h1>Something went wrong</h1>`));
  });
  return app;
}

function notFound(reply: FastifyReply) {
  return reply
    .code(404)
    .type('text/html; charset=utf-8')
    .send(
      layout(
        'Not found',
        html`<h1>Not found</h1>
          <p class="muted">No such claim or author.</p>`,
      ),
    );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config = loadCoreConfig();
  initObservability('web', config.SENTRY_DSN);
  // Crash, don't limp on: systemd restarts a clean process (constitution III: failures are visible).
  const die = async (error: unknown, event: string) => {
    captureError(error, { event });
    await flush();
    process.exit(1);
  };
  process.on(
    'unhandledRejection',
    (error) => void die(error, 'process.unhandled_rejection'),
  );
  process.on(
    'uncaughtException',
    (error) => void die(error, 'process.uncaught_exception'),
  );

  const cache = sharedCache(config.REDIS_URL); // the evidence cache in buildDeps is this client too
  const verdictExport = createVerdictExport({
    url: config.DATABASE_URL,
    maxConcurrent: config.EXPORT_MAX_CONCURRENT,
  });
  const app = buildServer({
    db: getDb(),
    botHandle: config.X_BOT_HANDLE,
    wager: wagerNetworks(config),
    analyticsToken: config.CF_ANALYTICS_TOKEN,
    cache,
    rateLimitPerMinute: config.RATE_LIMIT_PER_MINUTE,
    trustedProxies: config.TRUSTED_PROXIES,
    verdictExport,
  });
  // Caddy (or a cluster's ingress) in front terminates HTTPS; the app is never reachable directly from outside.
  await app.listen({ port: config.PORT, host: config.LISTEN_HOST });
  const metrics = startMetricsServer(config.METRICS_PORT, config.LISTEN_HOST);
  const deps = buildDeps(config);
  const bot = config.ENABLE_X ? buildBotDeps(deps) : null;
  // On X the lock job re-reads the real post; without X, the Stage 0 simulation file.
  const scheduler = config.ENABLE_JOBS
    ? await startScheduler({
        ...deps,
        botHandle: config.X_BOT_HANDLE, // the lock job reads an edit as the original was read (ADR 012)
        x: bot?.x, // follower-count claims read the X API; without X they wait as an outage (004 T420)
        reader: bot?.reader ?? createFileSourceReader(),
        sql: getLockSql(),
        bot,
      })
    : null; // started only once the server is up
  log('info', 'web server listening', {
    event: 'web.started',
    port: config.PORT,
    jobs: config.ENABLE_JOBS,
    x: Boolean(bot),
    feed: config.ENABLE_FEED ? (config.FEED_DRY_RUN ? 'dry_run' : 'live') : 'off',
  });
  const stop = async () => {
    try {
      await scheduler?.stop();
      await verdictExport.close(); // ends running exports, which would hold the close below
      await app.close();
      metrics?.close();
      await cache.close();
      await flush();
      await closeDb();
    } finally {
      process.exit(0);
    }
  };
  process.on('SIGINT', () => void stop());
  process.on('SIGTERM', () => void stop());
}
