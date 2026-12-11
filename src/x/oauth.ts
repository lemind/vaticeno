import { eq } from 'drizzle-orm';
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { z } from 'zod';
import { loadCoreConfig, xApiBase } from '../config.js';
import { type Db, getDb, getLockSql, type Tx } from '../db/client.js';
import { xToken } from '../db/schema.js';
import { withBlockingLock } from '../jobs/lock.js';
import { alert } from '../observe.js';

// OAuth 2.0 Authorization Code + PKCE, confidential client (INIT_SPEC §2: user context for writes).
const AUTHORIZE_URL = 'https://x.com/i/oauth2/authorize';
const TOKEN_URL = `${xApiBase()}/2/oauth2/token`;
// media.write: event posters (spec 005 FR-024). A token granted before it lacks it; uploads then fail and the post
// goes out as text until the owner logs the bot in again (`poc:auth`).
export const OAUTH_SCOPES = [
  'tweet.read',
  'tweet.write',
  'users.read',
  'offline.access',
  'media.write',
];
export const OAUTH_TOKEN_PATH = '.state/x-oauth.json';
const REFRESH_MARGIN_MS = 5 * 60 * 1000;

const TokenResponseSchema = z.object({
  access_token: z.string(),
  refresh_token: z.string().optional(),
  expires_in: z.number(),
  scope: z.string().optional(),
});

const StoredTokenSchema = z.object({
  access_token: z.string(),
  refresh_token: z.string(),
  expires_at: z.string(),
  scope: z.string().optional(),
});

export type StoredToken = z.infer<typeof StoredTokenSchema>;

export interface OAuthClientCredentials {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
}

export function createPkcePair() {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export function buildAuthorizeUrl(
  creds: OAuthClientCredentials,
  state: string,
  codeChallenge: string,
): string {
  const url = new URL(AUTHORIZE_URL);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', creds.clientId);
  url.searchParams.set('redirect_uri', creds.redirectUri);
  url.searchParams.set('scope', OAUTH_SCOPES.join(' '));
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  // URLSearchParams encodes spaces as '+'; X's authorize page wants %20 in `scope`.
  return url.toString().replaceAll('+', '%20');
}

async function requestToken(
  creds: OAuthClientCredentials,
  form: Record<string, string>,
): Promise<StoredToken> {
  const basic = Buffer.from(`${creds.clientId}:${creds.clientSecret}`).toString(
    'base64',
  );
  const res = await fetch(TOKEN_URL, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${basic}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams(form),
    signal: AbortSignal.timeout(30_000), // a hung X never holds the refresh lock for long
  });
  const body = await res.text();
  if (!res.ok)
    throw new Error(`X token endpoint ${res.status}: ${body.slice(0, 500)}`);

  const token = TokenResponseSchema.parse(JSON.parse(body));
  if (!token.refresh_token)
    throw new Error('No refresh_token returned — is offline.access in the scopes?');
  return {
    access_token: token.access_token,
    refresh_token: token.refresh_token,
    expires_at: new Date(Date.now() + token.expires_in * 1000).toISOString(),
    scope: token.scope,
  };
}

export function exchangeCodeForToken(
  creds: OAuthClientCredentials,
  code: string,
  codeVerifier: string,
) {
  return requestToken(creds, {
    grant_type: 'authorization_code',
    code,
    redirect_uri: creds.redirectUri,
    code_verifier: codeVerifier,
  });
}

// The login lives in the `x_token` row, sealed with X_TOKEN_KEY (spec 012 FR-1225); the file is its rollback
// mirror (data-model.md, "The bot's memory").
export type TokenStore = { db?: Db; key?: Buffer; path?: string };

const KEY_ID = 1; // the only key so far; a rotation adds a second id beside it
const AAD = Buffer.from('vaticeno x_token 1');

type SealedToken = {
  ciphertext: Buffer;
  iv: Buffer;
  authTag: Buffer;
  keyId: number;
};

export function sealToken(token: StoredToken, key: Buffer): SealedToken {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv).setAAD(AAD);
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(token), 'utf8'),
    cipher.final(),
  ]);
  return { ciphertext, iv, authTag: cipher.getAuthTag(), keyId: KEY_ID };
}

export function openToken(sealed: SealedToken, key: Buffer): StoredToken {
  if (sealed.keyId !== KEY_ID)
    throw new Error(`x_token is sealed with key ${sealed.keyId}, not ${KEY_ID}`);
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, sealed.iv)
      .setAAD(AAD)
      .setAuthTag(sealed.authTag);
    const plain = Buffer.concat([
      decipher.update(sealed.ciphertext),
      decipher.final(),
    ]);
    return StoredTokenSchema.parse(JSON.parse(plain.toString('utf8')));
  } catch (error) {
    throw new Error('x_token does not open with X_TOKEN_KEY: wrong key?', {
      cause: error,
    });
  }
}

export function tokenKey(store: TokenStore = {}): Buffer {
  if (store.key) return store.key;
  const key = loadCoreConfig().X_TOKEN_KEY;
  if (!key) throw new Error('X_TOKEN_KEY is not set: the X login cannot be read');
  return Buffer.from(key, 'base64');
}

// The one way the row is written: by a sign-in, a refresh and the import.
export async function writeTokenRow(
  db: Db | Tx,
  token: StoredToken,
  key: Buffer,
): Promise<void> {
  const row = {
    ...sealToken(token, key),
    expiresAt: new Date(token.expires_at),
    updatedAt: new Date(),
  };
  await db
    .insert(xToken)
    .values({ id: 1, ...row })
    .onConflictDoUpdate({ target: xToken.id, set: row });
}

export async function saveToken(
  token: StoredToken,
  store: TokenStore = {},
): Promise<void> {
  await writeTokenRow(store.db ?? getDb(), token, tokenKey(store));
  await mirrorToken(token, store);
}

// A backup: a failed write alerts and never blocks the login the database holds.
async function mirrorToken(token: StoredToken, store: TokenStore): Promise<void> {
  const path = store.path ?? OAUTH_TOKEN_PATH;
  try {
    await mkdir(dirname(path), { recursive: true });
    const tmpPath = `${path}.tmp`;
    await writeFile(tmpPath, JSON.stringify(token, null, 2) + '\n', { mode: 0o600 });
    await rename(tmpPath, path);
  } catch (error) {
    alert('x_token.mirror_failed', { path, error: String(error) });
  }
}

// The file in the format the release before spec 012 reads; null when there is none.
export async function readTokenFile(path: string): Promise<StoredToken | null> {
  try {
    return StoredTokenSchema.parse(JSON.parse(await readFile(path, 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

// Once the row holds the login, an unreadable mirror alerts and is skipped: the backup never stops posting.
async function readTokenMirror(path: string, hasRow: boolean) {
  try {
    return await readTokenFile(path);
  } catch (error) {
    if (!hasRow) throw error;
    alert('x_token.mirror_unreadable', { path, error: String(error) });
    return null;
  }
}

const NO_LOGIN = 'No X login saved. Run `npm run poc:auth` signed in as the bot.';

// A file the row has not seen stops posting rather than spend a dead token: never imported (no row), or
// refreshed by an older release after a rollback (a later expiry). docs/server.md says which import to run.
async function loadToken(store: TokenStore): Promise<StoredToken> {
  const key = tokenKey(store);
  const [row] = await (store.db ?? getDb())
    .select()
    .from(xToken)
    .where(eq(xToken.id, 1));
  const path = store.path ?? OAUTH_TOKEN_PATH;
  const file = await readTokenMirror(path, !!row);
  if (!row && file)
    throw new Error(
      `the X login is still only in ${path}: run \`npm run state:import\` (docs/server.md)`,
    );
  if (!row) throw new Error(NO_LOGIN);
  if (file && Date.parse(file.expires_at) > row.expiresAt.getTime())
    throw new Error(
      `${path} is newer than the database (a rollback ran): run \`npm run state:import -- --replace\``,
    );
  return openToken(row, key);
}

// What the saved login allows. An old token without a recorded scope allows nothing extra.
export async function tokenScopes(store: TokenStore = {}): Promise<string[]> {
  return (await loadToken(store)).scope?.split(' ').filter(Boolean) ?? [];
}

// Serializes refreshes across every process that shares the token (ADR 014).
export type RefreshLock = <T>(refresh: () => Promise<T>) => Promise<T>;

const advisoryLock: RefreshLock = (refresh) =>
  withBlockingLock(getLockSql(), 'x-oauth-refresh', refresh);

const SAVE_TRIES = 3;

// Refresh tokens rotate on every use, so the new pair is saved before it is returned.
// `forceRefresh`: the stored expiry can be wrong (e.g. a console-issued token), so a 401 forces one.
// `lock`: one refresh at a time across every process, and one that waited uses the token the other one got
// instead of spending the old refresh token again (ADR 014). No transaction is open while X is asked.
export async function getValidAccessToken(
  creds: OAuthClientCredentials,
  {
    forceRefresh = false,
    lock = advisoryLock,
    ...store
  }: { forceRefresh?: boolean; lock?: RefreshLock } & TokenStore = {},
): Promise<string> {
  const seen = await loadToken(store);
  if (!forceRefresh && Date.parse(seen.expires_at) - Date.now() > REFRESH_MARGIN_MS)
    return seen.access_token;

  return lock(async () => {
    const token = await loadToken(store); // read again: another process may have refreshed while we waited
    if (token.access_token !== seen.access_token) return token.access_token;
    const next = await requestToken(creds, {
      grant_type: 'refresh_token',
      refresh_token: token.refresh_token,
    });
    await saveRefreshed(next, store);
    return next.access_token;
  });
}

// X has spent the old refresh token: the new pair must land somewhere. The row is tried three times; if it
// still fails, the file keeps the pair and the next load refuses until `state:import -- --replace`.
async function saveRefreshed(next: StoredToken, store: TokenStore): Promise<void> {
  const key = tokenKey(store);
  for (let attempt = 1; ; attempt++) {
    try {
      await writeTokenRow(store.db ?? getDb(), next, key);
      break;
    } catch (error) {
      if (attempt < SAVE_TRIES) {
        await new Promise((resolve) => setTimeout(resolve, attempt * 1000));
        continue;
      }
      await mirrorToken(next, store);
      alert('x_token.save_failed', { error: String(error) });
      throw new Error('the refreshed X login is only in the mirror file', {
        cause: error,
      });
    }
  }
  await mirrorToken(next, store);
}
