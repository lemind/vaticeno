// The record as the feed (spec 002 US4, spec 005 US4): last week's counts. Written
// from the database alone — no AI, no link, no author — and pure, so every rule is testable without X.
import {
  hasTagsOrLinks,
  weightedLength,
  X_MAX_CHARS,
} from '../replies/templates.js';
import { withoutSlugs } from './claim-guard.js';

export type WeekCounts = {
  recorded: number;
  cameDue: number;
  hit: number;
  miss: number;
  void: number;
  open: number;
};

// Own-feed text rules (constitution VI): fits a post, no @mention, link or hashtag but a claim's slug.
function fits(text: string): boolean {
  return weightedLength(text) <= X_MAX_CHARS && !hasTagsOrLinks(withoutSlugs(text));
}

// The past week's numbers, no claim singled out. The same counts as the last record post, or a week with no
// claims and no verdicts → null.
export function recordPost(
  counts: WeekCounts,
  last: WeekCounts | null,
): string | null {
  const empty = Object.values(counts).every((n) => n === 0);
  const same = last !== null && JSON.stringify(counts) === JSON.stringify(last);
  if (empty || same) return null;
  const text =
    `The week on the record: ${counts.recorded} recorded, ${counts.cameDue} came due — ` +
    `${counts.hit} HIT, ${counts.miss} MISS, ${counts.void} VOID. ${counts.open} still open.`;
  return fits(text) ? text : null;
}
