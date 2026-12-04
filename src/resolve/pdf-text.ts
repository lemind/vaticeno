// Text of a PDF source document, read page by page and bounded in pages, time and concurrency (009 FR-901,
// plan "Limits"). Never extractText: it reads every page at once.
import { getResolvedPDFJS } from 'unpdf';

// UNRECONCILED: the plan's ceiling, not measured; the 40,000-character budget usually stops reading first (009 plan "Limits").
export const PDF_MAX_PAGES = 60;
// A 13.6 MB report opened and read in about 1.5 s on the server (2026-12-04); 10 s leaves room for a slower one.
export const PDF_TIMEOUT_MS = 10_000;

// A document that yields no text: scanned with no text layer, password-protected, corrupt, or too slow.
export class PdfUnreadable extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'PdfUnreadable';
  }
}

let queue: Promise<unknown> = Promise.resolve(); // one PDF parsed at a time in this process

export function pdfText(bytes: Uint8Array, maxChars: number): Promise<string> {
  const run = queue.then(() => readBounded(bytes, maxChars));
  queue = run.catch(() => undefined);
  return run;
}

async function readBounded(bytes: Uint8Array, maxChars: number): Promise<string> {
  const deadline = Date.now() + PDF_TIMEOUT_MS;
  const { getDocument } = await getResolvedPDFJS();
  // The loading task is kept so a timeout destroys the parse itself: the next PDF starts only after this one stops.
  const task = getDocument({
    data: bytes,
    disableFontFace: true,
    useSystemFonts: false,
    maxImageSize: 1, // text only: no image is ever decoded
    verbosity: 0, // errors only: pdf.js warns about fonts on every document
  });
  try {
    const pdf = await withDeadline(task.promise, deadline);
    let text = '';
    const pages = Math.min(pdf.numPages, PDF_MAX_PAGES);
    for (let n = 1; n <= pages && text.length < maxChars; n++) {
      const page = await withDeadline(pdf.getPage(n), deadline);
      const content = await withDeadline(page.getTextContent(), deadline);
      for (const item of content.items)
        if ('str' in item) text += item.str + (item.hasEOL ? '\n' : ' ');
      text += '\n';
      page.cleanup();
    }
    return text
      .replace(/[ \t\f\v\u00a0]+/g, ' ')
      .replace(/\s*\n\s*/g, '\n')
      .trim()
      .slice(0, maxChars);
  } catch (error) {
    throw new PdfUnreadable(`pdf not read: ${String(error)}`, { cause: error });
  } finally {
    await task.destroy();
  }
}

function withDeadline<T>(work: Promise<T>, deadline: number): Promise<T> {
  const left = deadline - Date.now();
  if (left <= 0) return Promise.reject(new Error('pdf read timed out'));
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('pdf read timed out')), left);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}
