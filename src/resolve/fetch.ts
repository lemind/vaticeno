// Fetch one source page or PDF and extract its text, in memory only (FR-029). Replay files keep the fingerprint
// (final URL, sha256, simhash, time, status, extractor, PDF links) — never the text.
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { type Cache, noCache } from '../cache/redis.js';
import { log } from '../log.js';
import { VERSION } from '../version.js';
import type { ReplayStore } from '../llm/replay.js';
import { PdfUnreadable, pdfText } from './pdf-text.js';
import { assertPublicUrl, type Get, getPublic, HostRefused } from './public-host.js';
import { simhash } from './similarity.js';
import { hostOf, registrableDomain } from './trust.js';

// One deadline for every hop and the body (001 T052). A 13.6 MB PDF downloaded in 0.84 s on the server (2026-12-04).
const TIMEOUT_MS = 15_000;
const MAX_BYTES = 3_000_000; // HTML (001 T052)
// Counted as bytes arrive. Measured 2026-12-04 on the server: a 13.6 MB PDF took peak memory 79 → 148 MB, with 177 MB
// available. UNRECONCILED: 20 MB (~100 MB, scaled from that) is not measured itself. See specs/009-pdf-reports/plan.md.
export const PDF_MAX_BYTES = 20_000_000;
// UNRECONCILED: chosen, not measured; a search redirect plus a site's own redirect take two (009 plan "Limits").
const MAX_REDIRECTS = 5;
const MAX_DOCUMENT_LINKS = 3; // PDF links kept from one page (009 T902); web-evidence follows at most two
export const MAX_TEXT_CHARS = 40_000; // what the judge reads; keeps a judge call around a cent
// Names the extractors' rules: a recorded hash is reproducible only by the extractor that made it (003 FR-019a).
export const HTML_EXTRACTOR = 'visible-text.v1';
export const PDF_EXTRACTOR = 'pdf-text.v1';
export const EXTRACTOR_VERSION = `${HTML_EXTRACTOR}+${PDF_EXTRACTOR}`;

// transient = network error, timeout, 429 or 5xx: retry later. Otherwise the page answered but can't be
// read (404, 403, not HTML or PDF, empty) — a real "nothing here", not an outage.
// The real version and a host that resolves: a site operator who looks us up should find something.
const USER_AGENT = `Mozilla/5.0 (compatible; vaticeno/${VERSION}; +https://vaticeno.n30sk.cc)`;

export class SourceUnavailable extends Error {
  readonly transient: boolean;
  constructor(message: string, options?: { cause?: unknown; transient?: boolean }) {
    super(message, options);
    this.name = 'SourceUnavailable';
    this.transient = options?.transient ?? true;
  }
}

const isTransientStatus = (status: number) =>
  status === 0 || status === 429 || status >= 500;

export type FetchedPage = {
  url: string; // final URL after redirects
  text: string; // visible text, in memory only; empty in replay mode
  sha256: string;
  simhash: string | null;
  retrievedAt: Date;
  extractor: string; // which of HTML_EXTRACTOR / PDF_EXTRACTOR made the text
  documents: string[]; // PDF links of an HTML page on its own site, absolute (009 FR-902); [] for a PDF
};

// Evidence pages are kept 10 minutes (spec 012 research R6): repeat fetches inside one run, never past the
// resolver's hourly re-read. In memory only (Redis without persistence, constitution V 2.13.0), never X.
const EVIDENCE_TTL_SECONDS = 600;
// A stored page is read back like any outside answer: anything else is a miss (an older build's shape).
const CachedPageSchema = z.object({
  url: z.string(),
  text: z.string(),
  sha256: z.string(),
  simhash: z.string().nullable(),
  retrievedAt: z.coerce.date(),
  extractor: z.string(),
  documents: z.array(z.string()),
});
const X_DOMAINS = new Set(['x.com', 'twitter.com', 't.co', 'twimg.com']);

const isXUrl = (url: string): boolean => {
  const host = hostOf(url);
  return host !== null && X_DOMAINS.has(registrableDomain(host));
};

const evidenceKey = (url: string) =>
  `evidence:${createHash('sha256').update(url).digest('hex')}`;

export function createPageFetcher(options: {
  mode: 'live' | 'record' | 'replay';
  store: ReplayStore;
  get?: Get; // tests pass a stub; live fetches connect only to public addresses (public-host.ts)
  cache?: Cache; // live mode only: a recording must fetch, and a replay reads its files
}) {
  const { mode, store, get = getPublic } = options;
  const cache = mode === 'live' ? (options.cache ?? noCache) : noCache;

  // `since`: a copy read before it is read again. The resolver passes its run's start, so a page is shared
  // within one run, and a re-read (the second read before money moves) never gets the first read's copy.
  return async function fetchPage(url: string, since?: Date): Promise<FetchedPage> {
    if (!cache.enabled || isXUrl(url)) return fetchFresh(url);
    const key = evidenceKey(url);
    const stored = await cache.get(key);
    if (stored !== null) {
      const page = cachedCopy(stored);
      if (page && (!since || page.retrievedAt >= since)) return page;
    }
    const page = await fetchFresh(url); // a failure throws, so it is never cached
    if (!isXUrl(page.url))
      await cache.set(key, JSON.stringify(page), EVIDENCE_TTL_SECONDS);
    return page;
  };

  function cachedCopy(stored: string): FetchedPage | null {
    try {
      return CachedPageSchema.parse(JSON.parse(stored));
    } catch (error) {
      log('warn', 'unreadable cached page; fetching again', {
        event: 'evidence.cache_unreadable',
        error: String(error),
      });
      return null;
    }
  }

  async function fetchFresh(url: string): Promise<FetchedPage> {
    if (mode === 'replay') {
      const entry = await store.get('fetch', { url });
      if (entry.kind !== 'fetch')
        throw new Error(`replay entry for fetch ${url} has kind ${entry.kind}`);
      if (entry.status < 200 || entry.status >= 300 || !entry.sha256) {
        throw new SourceUnavailable(
          `recorded fetch of ${url}: HTTP ${entry.status}`,
          { transient: isTransientStatus(entry.status) },
        );
      }
      return {
        url: entry.url,
        text: '',
        sha256: entry.sha256,
        simhash: entry.simhash,
        retrievedAt: new Date(entry.retrieved_at),
        extractor: entry.extractor ?? HTML_EXTRACTOR,
        documents: entry.documents ?? [],
      };
    }

    const retrievedAt = new Date();
    let finalUrl = url;
    let status = 0;
    let text = '';
    let extractor = HTML_EXTRACTOR;
    let documents: string[] = [];
    try {
      const response = await fetchPublic(url, get);
      finalUrl = response.url;
      status = response.status;
      const type = response.headers.get('content-type') ?? '';
      if (response.ok && /text\/(html|plain)|application\/xhtml/.test(type)) {
        const html = new TextDecoder().decode(await readCapped(response, MAX_BYTES));
        text = visibleText(html);
        documents = documentLinks(html, finalUrl);
      } else if (response.ok && /application\/pdf/.test(type)) {
        extractor = PDF_EXTRACTOR;
        const bytes = await readCapped(response, PDF_MAX_BYTES);
        // A cut PDF cannot be parsed, so too big is unreadable, like scanned, locked or corrupt (009 FR-901).
        if (bytes.byteLength > PDF_MAX_BYTES) status = 413;
        else text = await pdfText(bytes, MAX_TEXT_CHARS).catch(unreadablePdf);
      } else if (response.ok) {
        status = 415; // images and other types: not readable as a page here
      }
    } catch (error) {
      if (error instanceof HostRefused)
        throw new SourceUnavailable(`fetch ${url}: ${error.message}`, {
          transient: false,
        });
      if (mode === 'record')
        await store.put(
          'fetch',
          { url },
          {
            kind: 'fetch',
            url,
            sha256: null,
            simhash: null,
            retrieved_at: retrievedAt.toISOString(),
            status: 0,
          },
        );
      throw new SourceUnavailable(`fetch ${url} failed: ${String(error)}`, {
        cause: error,
      });
    }

    const ok = status >= 200 && status < 300 && text.length > 0;
    const sha256 = ok ? createHash('sha256').update(text).digest('hex') : null;
    const fingerprint = ok ? simhash(text) : null;
    if (mode === 'record') {
      await store.put(
        'fetch',
        { url },
        {
          kind: 'fetch',
          url: finalUrl,
          sha256,
          simhash: fingerprint,
          retrieved_at: retrievedAt.toISOString(),
          status,
          extractor,
          documents,
        },
      );
    }
    if (!ok || !sha256)
      throw new SourceUnavailable(`fetch ${url}: HTTP ${status}`, {
        transient: isTransientStatus(status),
      });
    return {
      url: finalUrl,
      text: text.slice(0, MAX_TEXT_CHARS),
      sha256,
      simhash: fingerprint,
      retrievedAt,
      extractor,
      documents,
    };
  }
}

// Redirects followed by hand, so every hop is checked to be on the public internet (009 T901a).
async function fetchPublic(url: string, get: Get): Promise<Response> {
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    assertPublicUrl(current); // the scheme, and a host given as an IP, which no lookup sees
    const response = await get(
      current,
      { 'User-Agent': USER_AGENT, Accept: 'text/html,text/plain,application/pdf' },
      signal,
    );
    const location = response.headers.get('location');
    if (response.status >= 300 && response.status < 400 && location) {
      await response.body?.cancel().catch(() => {});
      current = new URL(location, current).toString();
      continue;
    }
    Object.defineProperty(response, 'url', { value: current }); // a built Response has no url of its own
    return response;
  }
  throw new HostRefused(`more than ${MAX_REDIRECTS} redirects from ${url}`);
}

// Unreadable means "nothing here" (never retried); anything else still throws.
function unreadablePdf(error: unknown): string {
  if (error instanceof PdfUnreadable) return '';
  throw error;
}

// PDF links of an HTML page on the page's own registrable domain, absolute, deduplicated (009 FR-902).
export function documentLinks(html: string, pageUrl: string): string[] {
  const host = hostOf(pageUrl);
  if (!host) return [];
  const site = registrableDomain(host);
  const found = new Set<string>();
  for (const match of html.matchAll(/href\s*=\s*["']([^"'#]+)["']/gi)) {
    let link: URL;
    try {
      link = new URL(match[1]!.replace(/&amp;/g, '&'), pageUrl);
    } catch {
      continue;
    }
    if (!/\.pdf$/i.test(link.pathname) || !/^https?:$/.test(link.protocol)) continue;
    if (registrableDomain(link.hostname) !== site) continue;
    found.add(link.toString());
    if (found.size >= MAX_DOCUMENT_LINKS) break;
  }
  return [...found];
}

export type PageFetcher = ReturnType<typeof createPageFetcher>;

// The body up to `cap` bytes, counted as they arrive; reading stops once past it, so a longer body shows.
async function readCapped(response: Response, cap: number): Promise<Uint8Array> {
  const reader = response.body?.getReader();
  if (!reader) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (size <= cap) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
  }
  await reader.cancel().catch(() => {});
  return new Uint8Array(Buffer.concat(chunks));
}

// Visible text of an HTML page: no scripts, styles or tags; entities decoded; whitespace collapsed.
export function visibleText(html: string): string {
  return html
    .replace(/<(script|style|noscript|template|svg)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<br\s*\/?>|<\/(p|div|li|h[1-6]|tr|td|th|section|article)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, decodeEntity)
    .replace(/[ \t\f\v ]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .trim();
}

const NAMED: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '–',
  mdash: '—',
  rsquo: '’',
  lsquo: '‘',
  ldquo: '“',
  rdquo: '”',
};

function decodeEntity(match: string, body: string): string {
  if (body.startsWith('#')) {
    const code =
      body[1]?.toLowerCase() === 'x'
        ? parseInt(body.slice(2), 16)
        : parseInt(body.slice(1), 10);
    return Number.isFinite(code) && code > 0 && code < 0x110000
      ? String.fromCodePoint(code)
      : match;
  }
  return NAMED[body.toLowerCase()] ?? match;
}
