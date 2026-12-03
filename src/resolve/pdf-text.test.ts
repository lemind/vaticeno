// PDF source documents (009 FR-901): text is read; no text, a password or a broken file is unreadable.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { PdfUnreadable, pdfText } from './pdf-text.js';

const fixture = (name: string) =>
  new Uint8Array(
    readFileSync(new URL(`../../fixtures/pdf/${name}`, import.meta.url)),
  );

test('a PDF with a text layer is read', async () => {
  assert.equal(
    await pdfText(fixture('report.pdf'), 40_000),
    'Tax payments in 2025 amounted to SEK 220 billion.',
  );
});

test('a PDF with no text layer (a scan) gives no text, so the page is unreadable', async () => {
  assert.equal(await pdfText(fixture('no-text.pdf'), 40_000), '');
});

test('a password-protected PDF and a corrupt one are unreadable, never a crash', async () => {
  await assert.rejects(pdfText(fixture('locked.pdf'), 40_000), PdfUnreadable);
  await assert.rejects(pdfText(fixture('corrupt.pdf'), 40_000), PdfUnreadable);
});

test('reading stops at 60 pages and at the character budget', async () => {
  const text = await pdfText(fixture('61-pages.pdf'), 40_000);
  assert.match(text, /page 60 end/);
  assert.doesNotMatch(text, /page 61 end/);
  assert.equal((await pdfText(fixture('61-pages.pdf'), 30)).length, 30);
});
