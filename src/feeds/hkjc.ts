// The Hong Kong Jockey Club's race cards, read by the code (spec 005 FR-025, spec 006 T620b): every race of each
// meeting, its post time, prize money and runners; and the one call that prices a card's horses (race.v3). Used by
// the weekly race post and by `odds`; the model only prices horses a card names.
import { z } from 'zod';
import {
  type CallCost,
  jsonInText,
  sentencesOf,
  statesPrice,
} from '../llm/client.js';
import { loadInstruction } from '../llm/instructions.js';
import { log } from '../log.js';

export type CardRace = {
  name: string;
  date: string; // the meeting's day, Hong Kong time
  course: string;
  raceNo: number;
  start: string | null; // the post time, ISO UTC; null when the card gives none
  prize: number;
  horses: string[];
};
export type CardRunner = { horse: string; odds: string };
export type HtmlReader = (url: string) => Promise<string>;

const COURSES = { ST: 'Sha Tin', HV: 'Happy Valley' } as const;
const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

export const cardUrl = (date: string, course: string, raceNo: number) =>
  `https://racing.hkjc.com/racing/information/English/Racing/RaceCard.aspx?RaceDate=${date.replaceAll('-', '/')}&Racecourse=${course}&RaceNo=${raceNo}`;

// "THE PANASONIC CUP (HANDICAP)" → "The Panasonic Cup".
const titleCase = (text: string) =>
  text
    .replace(/\s*\((?:HANDICAP|HCP)\)\s*$/i, '')
    .toLowerCase()
    .replace(/\b[a-z]/g, (c) => c.toUpperCase())
    .trim();

const entities = (text: string) =>
  text
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCharCode(Number(code)))
    .replace(/&amp;/g, '&')
    .replace(/&nbsp;/g, ' ');

const textOf = (html: string) =>
  entities(html.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ');

const HK_UTC_OFFSET_H = 8; // Hong Kong keeps no summer time

// HACK(hkjc): OBSERVED 2026-11-13/12-25 — a card heads "Race 3 - ERICA HANDICAP Saturday, December 26, 2026, Sha Tin,
// 13:30 … Prize Money: $3,120,000", horses link with horseid=, stand-bys after a standbylist block. See specs/005-x-growth/spec.md FR-025.
// REVISIT: when the Jockey Club changes its race card page, or a weekend reads no meeting.
export function parseCard(
  html: string,
  date: string,
  course: keyof typeof COURSES,
): CardRace | null {
  const text = textOf(html);
  const [y, m, d] = date.split('-').map(Number) as [number, number, number];
  const head = text.match(
    new RegExp(
      `Race (\\d+) - (.+?) \\w+day, ${MONTHS[m - 1]} ${d}, ${y}, ${COURSES[course]}(?:, (\\d{1,2}):(\\d{2}))?`,
    ),
  );
  const start = head?.[3]
    ? new Date(
        Date.UTC(y, m - 1, d, Number(head[3]) - HK_UTC_OFFSET_H, Number(head[4])),
      ).toISOString()
    : null;
  const prize = text.match(/Prize Money: \$([\d,]+)/);
  if (!head || !prize) return null; // another day's card: the site shows the next meeting instead
  const starters = html.split('standbylist"')[0]!; // stand-by horses follow the field and may never start
  const horses = [
    ...new Set(
      [...starters.matchAll(/horseid=[^"]*"[^>]*>([^<]+)</gi)].map((h) =>
        titleCase(entities(h[1]!)),
      ),
    ),
  ];
  return {
    name: titleCase(head[2]!),
    date,
    course: COURSES[course],
    raceNo: Number(head[1]),
    start,
    prize: Number(prize[1]!.replaceAll(',', '')),
    horses,
  };
}

// The richest race of the weekend's meetings; null when no card for those days can be read.
export async function biggestRace(
  readHtml: HtmlReader,
  days: readonly string[],
): Promise<CardRace | null> {
  const races: CardRace[] = [];
  for await (const meeting of meetingsOn(readHtml, days)) races.push(...meeting);
  return races.sort((a, b) => b.prize - a.prize)[0] ?? null;
}

// "The Longines Hong Kong Cup (Group 1)" → ["longines", "hong", "kong", "cup"]: the words that name the race.
const raceWords = (name: string) =>
  name
    .toLowerCase()
    .replace(/\((?:group|class|g)\s*\d\)|\bclass\s*\d\b/g, ' ')
    .replace(/['’]/g, '')
    .split(/[^a-z0-9]+/)
    .filter((w) => w && !['the', 'handicap', 'hcp'].includes(w));

// The event names this race: the same words, or the card's name with a sponsor in front ("Hong Kong Cup" →
// "The Longines Hong Kong Cup"). Never a word inside another name: "Justin Rose" is not the "Rose Handicap".
export function namesRace(event: string, race: string): boolean {
  const asked = raceWords(event);
  const own = raceWords(race);
  if (!asked.length || !own.length || asked.join(' ').length < 4) return false;
  if (asked.join(' ') === own.join(' ')) return true;
  return asked.length >= 2 && own.slice(-asked.length).join(' ') === asked.join(' ');
}

// The card race an odds answer's event names ("Erica Handicap"); null when no meeting of those days has it.
// Stops at the first meeting that has it.
export async function findRace(
  readHtml: HtmlReader,
  days: readonly string[],
  event: string,
): Promise<CardRace | null> {
  if (!raceWords(event).length) return null;
  for await (const meeting of meetingsOn(readHtml, days)) {
    const race = meeting.find((r) => namesRace(event, r.name));
    if (race) return race;
  }
  return null;
}

// Each meeting of those days at either course, all its races read at once; a card that can't be read is skipped.
async function* meetingsOn(
  readHtml: HtmlReader,
  days: readonly string[],
): AsyncGenerator<CardRace[]> {
  for (const date of days)
    for (const course of Object.keys(COURSES) as Array<keyof typeof COURSES>) {
      const first = await readCard(readHtml, date, course, 1);
      if (!first) continue;
      const rest = await Promise.all(
        first.raceNos
          .filter((n) => n > 1)
          .map((no) => readCard(readHtml, date, course, no)),
      );
      yield [first.race, ...rest.flatMap((card) => (card ? [card.race] : []))];
    }
}

const CARD_TTL_MS = 30 * 60_000;

// The same card pages read again within half an hour come from memory: odds lookups on a race day read them often.
export function cachedReader(read: HtmlReader, ttlMs = CARD_TTL_MS): HtmlReader {
  const pages = new Map<string, { at: number; html: string }>();
  return async (url) => {
    const now = Date.now();
    const kept = pages.get(url);
    if (kept && now - kept.at < ttlMs) return kept.html;
    const html = await read(url);
    for (const [key, page] of pages) if (now - page.at >= ttlMs) pages.delete(key);
    pages.set(url, { at: now, html });
    return html;
  };
}

// "5/1", "9-2", "5:1", "evens", or a decimal price ("6.0", the pool's way) → the profit per unit staked.
export function oddsRatio(odds: string): number | null {
  const text = odds.trim().toLowerCase();
  if (/^(evs|evens|even)$/.test(text)) return 1;
  const fraction = text.match(/^(\d+(?:\.\d+)?)\s*[/:-]\s*(\d+(?:\.\d+)?)$/);
  if (fraction) {
    const ratio = Number(fraction[1]) / Number(fraction[2]);
    return Number.isFinite(ratio) && ratio > 0 ? ratio : null;
  }
  const decimal = Number(text);
  return Number.isFinite(decimal) && decimal > 1 ? decimal - 1 : null;
}

const RaceAnswer = z.object({
  runners: z
    .array(z.object({ horse: z.string().max(40), odds: z.string().max(12) }))
    .max(20),
});

// The prices a race answer (race.v3) gives for horses the card names, each once; [] when it can't be read.
export function runnersOnCard(
  text: string,
  horses: readonly string[],
): CardRunner[] {
  let raw: unknown;
  try {
    raw = JSON.parse(jsonInText(text));
  } catch {
    raw = null;
  }
  const parsed = RaceAnswer.safeParse(raw);
  if (!parsed.success) {
    log('info', 'race answer unreadable', {
      event: 'race.unreadable',
      answer_chars: text.length,
    });
    return []; // no prices, as the race post has always read it
  }
  const byName = new Map(horses.map((h) => [h.toLowerCase(), h]));
  const seen = new Set<string>();
  return parsed.data.runners.flatMap((r) => {
    const horse = byName.get(r.horse.trim().toLowerCase());
    if (!horse || seen.has(horse)) return [];
    seen.add(horse);
    return [{ horse, odds: r.odds }];
  });
}

export type RaceAnswerCall = {
  model: string;
  instructionVersion: string;
  system: string;
  input: string;
};
export type RacePricer = {
  groundedAnswer: (call: RaceAnswerCall) => Promise<{
    text: string;
    searched: boolean;
    sites?: string[];
    queries?: string[];
    urls: string[];
    toolTokens?: number;
    promptTokens?: number;
    costs: CallCost[];
  }>;
};

// One grounded call (race.v3) for a card's horses: the race post's and `odds`'s one way to price a race.
// `runners` is empty when no search stands behind the answer: prices from memory are never used (spec 006 T620).
export async function askRacePrices(llm: RacePricer, model: string, card: CardRace) {
  const answer = await llm.groundedAnswer({
    model,
    instructionVersion: 'race.v3',
    system: loadInstruction('race.v3'),
    input: JSON.stringify({
      race: card.name,
      date: card.date,
      course: card.course,
      race_no: card.raceNo,
      horses: card.horses,
    }),
  });
  // A price counts only if the answer's own sentences state it: the JSON alone may be memory (owner 2026-12-26).
  const said = sentencesOf(answer.text);
  const runners = answer.searched
    ? runnersOnCard(answer.text, card.horses).filter((r) => {
        const ratio = oddsRatio(r.odds);
        return (
          ratio !== null && (said.includes(r.odds) || statesPrice(said, 1 + ratio))
        );
      })
    : [];
  return { answer, runners };
}

async function readCard(
  readHtml: HtmlReader,
  date: string,
  course: keyof typeof COURSES,
  raceNo: number,
): Promise<{ race: CardRace; raceNos: number[] } | null> {
  let html: string;
  try {
    html = await readHtml(cardUrl(date, course, raceNo));
  } catch (error) {
    log('info', 'race card not read', {
      event: 'feed.race_card_unread',
      date,
      course,
      raceNo,
      error: String(error).slice(-100),
    });
    return null;
  }
  const race = parseCard(html, date, course);
  if (!race) return null;
  const raceNos = [
    ...new Set([...html.matchAll(/RaceNo=(\d+)/g)].map((n) => Number(n[1]))),
  ].sort((a, b) => a - b);
  return { race, raceNos };
}

// The card page as HTML: the horse links are in the markup, which the page reader's visible text drops.
export async function readHtml(url: string): Promise<string> {
  const response = await fetch(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(15_000),
    headers: {
      'User-Agent': 'Mozilla/5.0 (compatible; vaticeno; +https://vaticeno.n30sk.cc)',
    },
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.text();
}
