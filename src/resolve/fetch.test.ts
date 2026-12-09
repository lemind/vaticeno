// The page fetcher (009): PDFs, the issuer's document links, byte caps and redirects off the internet.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { createReplayStore } from '../llm/replay.js';
import {
  createPageFetcher,
  documentLinks,
  PDF_MAX_BYTES,
  SourceUnavailable,
} from './fetch.js';

const PUBLIC = 'https://93.184.216.34'; // an IP literal: no DNS in tests
let routes: Record<string, () => Response> = {};
const serve = (next: Record<string, () => Response>) => {
  routes = next;
};
const fetchPage = createPageFetcher({
  mode: 'live',
  store: createReplayStore(),
  get: async (url) => routes[url]?.() ?? new Response('missing', { status: 404 }),
});

test('PDF links of a page: absolute, own site only, deduplicated, at most 3', () => {
  const html = `
    <a href="/app/report-2026.pdf">en</a> <a href="/app/report-2026.pdf">again</a>
    <a href="https://cdn.issuer.se/r.PDF?x=1&amp;y=2">cdn</a>
    <a href="https://other.example/report.pdf">elsewhere</a>
    <a href="/news.html">page</a> <a href="b.pdf">b</a> <a href="c.pdf">c</a>`;
  assert.deepEqual(documentLinks(html, 'https://issuer.se/2026/page/'), [
    'https://issuer.se/app/report-2026.pdf',
    'https://cdn.issuer.se/r.PDF?x=1&y=2',
    'https://issuer.se/2026/page/b.pdf',
  ]);
});

test('a PDF is fetched and read like a page; an HTML page carries its document links', async () => {
  const pdf = readFileSync(
    new URL('../../fixtures/pdf/report.pdf', import.meta.url),
  );
  serve({
    [`${PUBLIC}/r.pdf`]: () =>
      new Response(pdf, { headers: { 'content-type': 'application/pdf' } }),
    [`${PUBLIC}/`]: () =>
      new Response('<p>Out now</p><a href="/r.pdf">report</a>', {
        headers: { 'content-type': 'text/html' },
      }),
  });
  const report = await fetchPage(`${PUBLIC}/r.pdf`);
  assert.equal(report.text, 'Tax payments in 2025 amounted to SEK 220 billion.');
  assert.equal(report.extractor, 'pdf-text.v1');
  const page = await fetchPage(`${PUBLIC}/`);
  assert.deepEqual(page.documents, [`${PUBLIC}/r.pdf`]);
});

test('an unreadable PDF is "nothing here", never an outage', async () => {
  const locked = readFileSync(
    new URL('../../fixtures/pdf/locked.pdf', import.meta.url),
  );
  serve({
    [`${PUBLIC}/l.pdf`]: () =>
      new Response(locked, { headers: { 'content-type': 'application/pdf' } }),
  });
  await assert.rejects(
    fetchPage(`${PUBLIC}/l.pdf`),
    (error: unknown) => error instanceof SourceUnavailable && !error.transient,
  );
});

test('the PDF byte cap counts what arrives, whatever Content-Length says', async () => {
  serve({
    [`${PUBLIC}/big.pdf`]: () =>
      new Response(new Uint8Array(PDF_MAX_BYTES + 1), {
        headers: { 'content-type': 'application/pdf', 'content-length': '100' },
      }),
  });
  await assert.rejects(
    fetchPage(`${PUBLIC}/big.pdf`),
    (error: unknown) =>
      error instanceof SourceUnavailable &&
      !error.transient &&
      /413/.test(error.message),
  );
});

test('a redirect to a private address is refused at that hop', async () => {
  serve({
    [`${PUBLIC}/go`]: () =>
      new Response(null, {
        status: 302,
        headers: { location: 'http://169.254.169.254/meta' },
      }),
  });
  await assert.rejects(
    fetchPage(`${PUBLIC}/go`),
    (error: unknown) => error instanceof SourceUnavailable && !error.transient,
  );
});

test('evidence pages are cached 10 minutes by URL; an X URL never is (spec 012 T1227)', async () => {
  const stored = new Map<string, string>();
  const touched: string[] = [];
  const cache = {
    enabled: true,
    get: async (key: string) => (touched.push(key), stored.get(key) ?? null),
    set: async (key: string, value: string, ttl: number) => {
      assert.equal(ttl, 600);
      stored.set(key, value);
    },
    del: async () => {},
    hit: async () => null,
    close: async () => {},
  };
  let fetches = 0;
  const page = () => {
    fetches++;
    return new Response('<p>Final score 2-1</p>', {
      headers: { 'content-type': 'text/html' },
    });
  };
  const cached = createPageFetcher({
    mode: 'live',
    store: createReplayStore(),
    cache,
    get: async () => page(),
  });
  const first = await cached(`${PUBLIC}/score`);
  const again = await cached(`${PUBLIC}/score`);
  assert.equal(fetches, 1, 'the repeat came from the cache');
  assert.deepEqual(again, first);
  assert.ok(again.retrievedAt instanceof Date);

  touched.length = 0;
  for (const url of [
    'https://x.com/a/status/1',
    'https://mobile.twitter.com/a',
    'https://t.co/abc',
  ])
    await cached(url);
  assert.equal(fetches, 4, 'every X URL fetched afresh');
  assert.deepEqual(touched, [], 'the cache never asked for X');
  assert.equal(stored.size, 1);

  // A copy read before the run started is read again: the second read before money moves is never the first.
  const later = new Date(first.retrievedAt.getTime() + 1);
  const reread = await cached(`${PUBLIC}/score`, later);
  assert.equal(fetches, 5, 'a copy older than the run is fetched afresh');
  assert.ok(reread.retrievedAt >= later);
  await cached(`${PUBLIC}/score`, later);
  assert.equal(fetches, 5, 'the fresh copy serves the rest of the run');

  // An entry in another shape (an older build) is a miss, never a failed run.
  for (const key of stored.keys()) stored.set(key, '{"url":1}');
  await cached(`${PUBLIC}/score`);
  assert.equal(fetches, 6, 'an unreadable entry is fetched afresh');
});
