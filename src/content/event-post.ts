// The event post's text (spec 005 FR-021, FR-021a): a fixed sentence with three slots (event, date, place), the
// bookmakers' odds on one line, and one of a few fixed closing lines. The model fills slots, never the sentence.
import type { OddsLookup } from '../bot/odds.js';
import { oddsText } from '../bot/odds-format.js';
import {
  hasTagsOrLinks,
  weightedLength,
  X_MAX_CHARS,
} from '../replies/templates.js';
import type { FoundEvent } from './event-check.js';

const CLOSINGS = [
  'Have a call? Tag Vaticeno before it starts.',
  'Got a prediction? Put it on the record before it starts.',
  'Make your call before it starts. Vaticeno keeps score.',
] as const;

const longDay = (iso: string) =>
  new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-GB', {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
  });

export type EventOdds = NonNullable<OddsLookup['priced']>;

// The sentence, or null when a slot is too long or carries anything an own post may not (constitution VI). Free:
// checked before any paid odds lookup.
export function eventSentence(event: FoundEvent): string | null {
  const name = event.name.trim();
  const place = event.place.trim();
  if (!name || name.length > 80 || place.length > 60) return null;
  const where = place ? ` at ${place}` : '';
  const sentence = `${name} is scheduled for ${longDay(event.date)}${where}.`;
  return weightedLength(sentence) <= X_MAX_CHARS && !hasTagsOrLinks(sentence)
    ? sentence
    : null;
}

// The whole post, or null when the odds fit beside the sentence with no closing line. The drawn closing is tried
// first, then the others.
export function eventPostText(
  event: FoundEvent,
  odds: EventOdds,
  random: () => number = Math.random,
): string | null {
  const sentence = eventSentence(event);
  if (!sentence) return null;
  const first = Math.floor(random() * CLOSINGS.length);
  for (let i = 0; i < CLOSINGS.length; i++) {
    const closing = CLOSINGS[(first + i) % CLOSINGS.length]!;
    const room = X_MAX_CHARS - weightedLength(`${sentence}\n\nOdds: \n\n${closing}`);
    const prices = room > 0 ? oddsText('', odds.lines, odds.exact, room) : null;
    if (!prices) continue;
    const text = `${sentence}\n\nOdds: ${prices}\n\n${closing}`;
    if (weightedLength(text) <= X_MAX_CHARS && !hasTagsOrLinks(text)) return text;
  }
  return null;
}
