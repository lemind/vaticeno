// PDF source documents (009 FR-901): text is read; no text, a password or a broken file is unreadable.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { MAX_TEXT_CHARS } from './fetch.js';
import { PDF_MAX_PAGES, PdfUnreadable, pdfText } from './pdf-text.js';

const fixture = (name: string) =>
  new Uint8Array(
    readFileSync(new URL(`../../fixtures/pdf/${name}`, import.meta.url)),
  );

test('a PDF with a text layer is read', async () => {
  assert.equal(
    await pdfText(fixture('report.pdf'), MAX_TEXT_CHARS),
    'Tax payments in 2025 amounted to SEK 220 billion.',
  );
});

test('a PDF with no text layer (a scan) gives no text, so the page is unreadable', async () => {
  assert.equal(await pdfText(fixture('no-text.pdf'), MAX_TEXT_CHARS), '');
});

test('a password-protected PDF and a corrupt one are unreadable, never a crash', async () => {
  await assert.rejects(
    pdfText(fixture('locked.pdf'), MAX_TEXT_CHARS),
    PdfUnreadable,
  );
  await assert.rejects(
    pdfText(fixture('corrupt.pdf'), MAX_TEXT_CHARS),
    PdfUnreadable,
  );
});

test('reading stops at the page limit and at the character budget', async () => {
  const text = await pdfText(fixture('61-pages.pdf'), MAX_TEXT_CHARS);
  assert.equal(PDF_MAX_PAGES, 60, 'the 61-page fixture is one page over the limit');
  assert.match(text, /page 60 end/);
  assert.doesNotMatch(text, /page 61 end/);
  assert.equal((await pdfText(fixture('61-pages.pdf'), 30)).length, 30);
});
