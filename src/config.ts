import { isIP } from 'node:net';
import { BROKERS } from './db/schema.js';
import { parseWagerNetworks } from './wager/networks.js';
import { z } from 'zod';

const EnvSchema = z.object({
  X_BEARER_TOKEN: z.string().min(1, 'X_BEARER_TOKEN is required (see .env.example)'),
  X_BOT_USER_ID: z
    .string()
    .regex(/^\d{1,19}$/)
    .optional(),
  X_BOT_HANDLE: z
    .string()
    .regex(/^\w{1,15}$/)
    .default('vaticeno'),
  POLL_INTERVAL_SEC: z.coerce.number().int().min(15).default(60),

  X_OAUTH2_CLIENT_ID: z.string().optional(),
  X_OAUTH2_CLIENT_SECRET: z.string().optional(),
  X_OAUTH2_REDIRECT_URI: z.url().default('http://localhost:3033/callback'),
  // OAuth 1.0a keys of the bot (console → Keys and tokens): only the poster upload uses them (005 FR-024).
  X_API_KEY: z.string().optional(),
  X_API_KEY_SECRET: z.string().optional(),
  X_ACCESS_TOKEN: z.string().optional(),
  X_ACCESS_TOKEN_SECRET: z.string().optional(),
  // Pre-approval test gate (INIT_SPEC §10): only these authors ever get a reply.
  REPLY_ALLOWLIST_USER_IDS: z
    .string()
    .default('')
    .transform((raw) =>
      raw
        .split(',')
        .map((id) => id.trim())
        .filter(Boolean),
    ),
  // Self-imposed rate caps, INIT_SPEC §6.1.
  REPLY_MAX_PER_AUTHOR_PER_HOUR: z.coerce.number().int().min(0).default(3),
  REPLY_MAX_PER_DAY: z.coerce.number().int().min(0).default(300),
  // Wager link replies per UTC day: a post with a URL is priced well above a plain one (003 FR-038).
  // PROVISIONAL: the number is the owner's to set; the price is UNRECONCILED until a real reply is billed.
  WAGER_LINKS_PER_DAY: z.coerce.number().int().min(0).default(10),
  // The host the wager link names, written as plain text in the reply (003 FR-039).
  PUBLIC_HOST: z
    .string()
    .regex(/^[a-z0-9.-]+$/)
    .default('vaticeno.n30sk.cc'),
});

export type Config = z.infer<typeof EnvSchema>;

export function loadConfig(): Config {
  const parsed = EnvSchema.safeParse(process.env);
  if (!parsed.success) {
    throw new Error(`Invalid env: ${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}

// Stage 0 core (DB, models, observability). Separate from the POC config so neither breaks the other.
const optionalText = z
  .string()
  .trim()
  .transform((v) => v || undefined)
  .optional();
const DEFAULT_MODEL = 'gemini-3.1-flash-lite';
// Replies to people run on a fuller model than the parser; every other call stays lite (001 FR-033b).
const DEFAULT_ANSWER_MODEL = 'gemini-3.8-flash';
// An empty `KEY=` line in .env means "use the default" — never 0, and never a validation error.
const blankIsUnset = (v: unknown) =>
  typeof v === 'string' && v.trim() === '' ? undefined : v;
const commaList = <T extends string>(item: z.ZodType<T, string>, fallback = '') =>
  z.preprocess(
    blankIsUnset,
    z
      .string()
      .default(fallback)
      .transform((raw) =>
        raw
          .split(',')
          .map((part) => part.trim())
          .filter(Boolean),
      )
      .pipe(z.array(item)),
  );
const port = z.coerce.number().int().min(1).max(65535);
// An address or a CIDR range, v4 or v6.
const ipOrCidr = z.string().refine((value) => {
  const [address, prefix, extra] = value.split('/');
  const family = isIP(address ?? '');
  if (!family || extra !== undefined) return false;
  if (prefix === undefined) return true;
  const bits = Number(prefix);
  return /^\d+$/.test(prefix) && bits <= (family === 4 ? 32 : 128);
}, 'an IP address or CIDR range');

// The stub of the load runs stands in for X and the model through these (spec 012 research R7); production refuses
// an override, so a real deploy can only ever talk to the real hosts.
export const DEFAULT_X_API_BASE = 'https://api.x.com';
const baseUrl = z.preprocess(
  blankIsUnset,
  z
    .url()
    .transform((url) => url.replace(/\/+$/, ''))
    .optional(),
);

export function xApiBase(env: NodeJS.ProcessEnv = process.env): string {
  const override = baseUrl.parse(env.X_API_BASE);
  if (override && env.NODE_ENV === 'production')
    throw new Error('X_API_BASE is refused with NODE_ENV=production');
  return override ?? DEFAULT_X_API_BASE;
}

const modelId = z.preprocess(
  (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
  z.string().trim().min(1).default(DEFAULT_MODEL),
);

// The brokers whose publisher runs here; recordEvent reads it on its own (src/events/record.ts), so one schema serves both.
const EventBrokersSchema = commaList(z.enum(BROKERS));

export function eventBrokers(
  env: NodeJS.ProcessEnv = process.env,
): (typeof BROKERS)[number][] {
  return EventBrokersSchema.parse(env.EVENT_BROKERS);
}

const CoreEnvSchema = z
  .object({
    DATABASE_URL: z
      .string()
      .regex(/^postgres(ql)?:\/\//, 'DATABASE_URL must be a postgres:// URL'),
    LLM_MODE: z.enum(['live', 'record', 'replay']).default('replay'),
    GEMINI_API_KEY: optionalText,
    // Model IDs are part of every replay key, so replay needs them too. Defaults = the tiers the
    // corpus / seeds runs chose (T035, T060); override in .env to try another tier.
    NORMALIZER_MODEL: modelId,
    ANSWER_MODEL: z.preprocess(
      (v) => (typeof v === 'string' && v.trim() === '' ? undefined : v),
      z.string().trim().min(1).default(DEFAULT_ANSWER_MODEL),
    ),
    JUDGE_MODEL_A: modelId,
    JUDGE_MODEL_B: modelId,
    ARBITER_MODEL: modelId,
    SENTRY_DSN: optionalText,
    // Cloudflare Web Analytics site token (spec 005 FR-001): set, the public pages carry its beacon.
    CF_ANALYTICS_TOKEN: z
      .string()
      .trim()
      .regex(/^([0-9a-f]{32})?$/, 'a 32-character hex token')
      .transform((v) => v || undefined)
      .optional(),
    PORT: port.default(3000),
    // The droplet listens on loopback behind Caddy; a cluster pod on every address, for its ingress (spec 012).
    LISTEN_HOST: z.preprocess(blankIsUnset, z.ipv4().default('127.0.0.1')),
    // Run the jobs (lock, expiry, resolver) inside the web server. Exactly one instance may set it.
    ENABLE_JOBS: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),
    // With ENABLE_JOBS: read mentions on X, record claims and post replies (needs the X_* variables).
    ENABLE_X: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),
    // Own-feed content jobs (spec 002): pool reposts, the daily original, receipts.
    ENABLE_FEED: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),
    // Tron (spec 007) is built and paused: a Tron entry in WAGER_NETWORKS is refused until this is true.
    ENABLE_TRON: z
      .enum(['true', 'false'])
      .default('false')
      .transform((v) => v === 'true'),
    // On (the default): picks are logged, nothing is posted. Posting needs an explicit false.
    FEED_DRY_RUN: z
      .enum(['true', 'false'])
      .default('true')
      .transform((v) => v === 'true'),
    // Shown on the public front page as the account to tag; the same default as the X config's.
    X_BOT_HANDLE: z
      .string()
      .regex(/^\w{1,15}$/)
      .default('vaticeno'),
    // Authors whose claims an own-feed post may show (constitution VI 2.10.0, 005 FR-014a/b).
    FEED_SHOW_AUTHOR_IDS: z
      .string()
      .default('')
      .transform((raw) =>
        raw
          .split(',')
          .map((id) => id.trim())
          .filter(Boolean),
      )
      .pipe(z.array(z.string().regex(/^\d{1,19}$/, 'a numeric X user id'))),
    // The feed stops for the day once its recorded X and model costs reach this. 0.15/day ≈ $4.5 a month,
    // the ceiling spec 002 SC-002 asks for; the planned run costs about $0.10 a day.
    FEED_DAILY_USD_CAP: z.preprocess(
      blankIsUnset,
      z.coerce.number().min(0.01).default(0.15),
    ),
    // The wager page (003 Story 5). Public addresses only; without them the page says wagering is off.
    ESCROW_ADDRESS: z.preprocess(
      blankIsUnset,
      z
        .string()
        .regex(/^0x[0-9a-fA-F]{40}$/)
        .optional(),
    ),
    STAKE_TOKEN_ADDRESS: z.preprocess(
      blankIsUnset,
      z
        .string()
        .regex(/^0x[0-9a-fA-F]{40}$/)
        .optional(),
    ),
    ESCROW_CHAIN_ID: z.coerce.number().int().default(84532),
    // 1: the deployed testnet escrow (002); 2: credits, withdraw and caps (007). The worker reads the same.
    ESCROW_VERSION: z.preprocess(
      blankIsUnset,
      z.coerce
        .number()
        .pipe(z.union([z.literal(1), z.literal(2)]))
        .default(1),
    ),
    // Stage 4: every network wagering is on, `chainId:version:escrow:token,…` (src/wager/networks.ts). Replaces
    // ESCROW_ADDRESS, STAKE_TOKEN_ADDRESS, ESCROW_CHAIN_ID and ESCROW_VERSION, which name one network.
    WAGER_NETWORKS: optionalText,
    // The nodes the browser reads the one Stage 2 network through, tried in order: free ones rate-limit (003
    // plan). Unset: that network's list in src/wager/networks.ts, which is also where WAGER_NETWORKS' come from.
    PUBLIC_RPC_URLS: z.preprocess(
      blankIsUnset,
      z
        .string()
        .optional()
        .transform((raw) =>
          raw
            ?.split(',')
            .map((url) => url.trim())
            .filter(Boolean),
        )
        .pipe(z.array(z.url()).min(1).optional()),
    ),
    // The local verifier (003 Stage 3, decision 005). off: never called. shadow: asked, recorded, ignored.
    VERIFIER_MODE: z.preprocess(
      blankIsUnset,
      z.enum(['off', 'shadow']).default('off'),
    ),
    VERIFIER_URL: z.preprocess(blankIsUnset, z.url().optional()),
    VERIFIER_KEY: optionalText,
    // Path to the vaticeno-bot service account's JSON key, kept outside the repo.
    VERIFIER_SA_KEY_FILE: optionalText,
    NODE_ENV: optionalText,

    // ── Spec 012: brokers, cache, pooler, metrics. Each unset → that part is off. ──
    // The brokers whose publisher runs here: each event gets a pending row for these only (src/events/record.ts).
    EVENT_BROKERS: EventBrokersSchema,
    // `host:port,…` of the event log.
    KAFKA_BROKERS: commaList(z.string().regex(/^[\w.-]+:\d{1,5}$/, 'host:port')),
    RABBITMQ_URL: z.preprocess(
      blankIsUnset,
      z
        .string()
        .regex(/^amqps?:\/\//, 'an amqp:// URL')
        .optional(),
    ),
    REDIS_URL: z.preprocess(
      blankIsUnset,
      z
        .string()
        .regex(/^rediss?:\/\//, 'a redis:// URL')
        .optional(),
    ),
    // transaction: behind a transaction pooler (page replicas only); session advisory locks then refuse to run.
    DATABASE_POOLER: z.preprocess(
      blankIsUnset,
      z.enum(['session', 'transaction']).default('session'),
    ),
    RATE_LIMIT_PER_MINUTE: z.preprocess(
      blankIsUnset,
      z.coerce.number().int().min(1).default(120),
    ),
    // Only a socket from one of these may set the client address by a forwarded header; never blanket trust.
    // Loopback by default: on the droplet the app listens on 127.0.0.1 only, so every socket is Caddy's.
    TRUSTED_PROXIES: commaList(ipOrCidr, '127.0.0.1,::1'),
    X_API_BASE: baseUrl,
    GEMINI_BASE_URL: baseUrl,
    // A listener of its own for Prometheus, never the public port. Unset (production) → no listener.
    METRICS_PORT: z.preprocess(blankIsUnset, port.optional()),
    // Connections per process in the query pool; 5 is what the Supabase pooler affords (001 research R1).
    DATABASE_POOL_MAX: z.preprocess(
      blankIsUnset,
      z.coerce.number().int().min(1).max(50).default(5),
    ),
    EXPORT_MAX_CONCURRENT: z.preprocess(
      blankIsUnset,
      z.coerce.number().int().min(1).default(1),
    ),
    // Seals the X token in Postgres (AES-256-GCM, spec 012 FR-1225): 32 bytes, base64. Environment only.
    X_TOKEN_KEY: z.preprocess(
      blankIsUnset,
      z
        .string()
        .refine(
          (value) =>
            /^[A-Za-z0-9+/]+={0,2}$/.test(value) &&
            Buffer.from(value, 'base64').length === 32,
          '32 bytes, base64',
        )
        .optional(),
    ),
  })
  .superRefine((env, ctx) => {
    if (env.DATABASE_POOLER === 'transaction' && env.ENABLE_JOBS)
      ctx.addIssue({
        code: 'custom',
        path: ['DATABASE_POOLER'],
        message:
          'DATABASE_POOLER=transaction cannot run jobs: they hold session advisory locks (set ENABLE_JOBS=false)',
      });
    if (env.NODE_ENV === 'production')
      for (const name of ['X_API_BASE', 'GEMINI_BASE_URL'] as const)
        if (env[name])
          ctx.addIssue({
            code: 'custom',
            path: [name],
            message: `${name} is refused with NODE_ENV=production`,
          });
    if (env.METRICS_PORT !== undefined && env.METRICS_PORT === env.PORT)
      ctx.addIssue({
        code: 'custom',
        path: ['METRICS_PORT'],
        message: 'METRICS_PORT must differ from the public PORT',
      });
    if (
      env.VERIFIER_MODE !== 'off' &&
      !(env.VERIFIER_URL && env.VERIFIER_KEY && env.VERIFIER_SA_KEY_FILE)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['VERIFIER_MODE'],
        message: `VERIFIER_MODE=${env.VERIFIER_MODE} needs VERIFIER_URL, VERIFIER_KEY and VERIFIER_SA_KEY_FILE`,
      });
    }
    if (env.LLM_MODE !== 'replay' && !env.GEMINI_API_KEY) {
      ctx.addIssue({
        code: 'custom',
        path: ['GEMINI_API_KEY'],
        message: `GEMINI_API_KEY is required when LLM_MODE=${env.LLM_MODE}`,
      });
    }
    if (env.WAGER_NETWORKS) {
      if (env.ESCROW_ADDRESS || env.STAKE_TOKEN_ADDRESS)
        ctx.addIssue({
          code: 'custom',
          path: ['WAGER_NETWORKS'],
          message:
            'WAGER_NETWORKS replaces ESCROW_ADDRESS and STAKE_TOKEN_ADDRESS: set one or the other',
        });
      // Never ignored in silence: with several networks, each one's nodes are listed in src/wager/networks.ts.
      if (env.PUBLIC_RPC_URLS)
        ctx.addIssue({
          code: 'custom',
          path: ['PUBLIC_RPC_URLS'],
          message:
            "PUBLIC_RPC_URLS names one network's nodes; with WAGER_NETWORKS, list them in src/wager/networks.ts",
        });
      try {
        const tron = parseWagerNetworks(env.WAGER_NETWORKS).filter(
          (n) => n.family === 'tron',
        );
        if (tron.length > 0 && !env.ENABLE_TRON)
          throw new Error(
            `Tron is switched off (ENABLE_TRON=false): ${tron.map((n) => n.key).join(', ')}`,
          );
      } catch (error) {
        ctx.addIssue({
          code: 'custom',
          path: ['WAGER_NETWORKS'],
          message: (error as Error).message,
        });
      }
    }
  });

export type CoreConfig = z.infer<typeof CoreEnvSchema>;

export function loadCoreConfig(env: NodeJS.ProcessEnv = process.env): CoreConfig {
  const parsed = CoreEnvSchema.safeParse(env);
  if (!parsed.success) {
    throw new Error(`Invalid env: ${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}
