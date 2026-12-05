// One reading of an X post for every step that uses it (spec 010, ADR 012): routing, the contract model, and the
// follower-account check each take their view from here, so no path prepares a post its own way. Memory only (§6.9).

declare const prepared: unique symbol;

export type PostReading = {
  readonly body: string; // every handle off, spaces collapsed: what routing and command words key on
  readonly forModel: string; // what the normalizer reads (004 T428, T439)
  readonly posted: string; // the post as X delivered it: whose followers a count is about (004 T419)
  readonly [prepared]: true; // only readPost() makes one, so a raw string cannot reach the model
};

// A t.co link, with its query string when the app added one, up to the punctuation that ends the
// sentence; and the same link when brackets hold nothing else, so no empty pair is left behind.
const TCO_LINK = /\bhttps?:\/\/t\.co\/\w+(?:\?\S*?)?(?=[\s)\].,!?]|$)/gi;
const LINK_IN_BRACKETS = /\(\s*https?:\/\/t\.co\/\w+(?:\?\S*?)?\s*\)/gi;

export const escapeRegExp = (text: string) =>
  text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// `typedFrom`: where the author's own words start, after X's reply prefix (display_text_range[0]).
export function readPost(
  raw: string,
  typedFrom: number | undefined,
  botHandle: string,
): PostReading {
  return {
    body: raw.replace(/@\w+/g, ' ').replace(/\s+/g, ' ').trim(),
    forModel: forModel(raw, botHandle, typedFrom ?? 0),
    posted: raw,
  } as PostReading;
}

// HACK(x,gemini): OBSERVED 2026-10-17 — X rewrites links as t.co, and a dated result carrying one reads
// to the normalizer as a news headline, so two real predictions were refused (004 T428). Only the text
// the model judges is stripped; routing keeps the body as posted.
// REVISIT: drop this if the normalizer stops treating a bare link as a mark of news.
// The author's own words keep the handles they typed: a handle names whom a claim is about (004 T439).
// X's reply prefix (before `typedFrom`) and our own handle are not part of the prediction.
function forModel(text: string, botHandle: string, typedFrom: number): string {
  const ours = new RegExp(
    `(?<![\\w@])@${escapeRegExp(botHandle.replace(/^@/, ''))}\\b`,
    'gi',
  );
  return Array.from(text)
    .slice(typedFrom)
    .join('')
    .replace(ours, ' ')
    .replace(LINK_IN_BRACKETS, ' ') // the brackets too, when they held only the link
    .replace(TCO_LINK, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
