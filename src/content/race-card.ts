// The weekend's biggest Hong Kong race, read by the code from the Jockey Club's own race cards (spec 005 FR-025):
// every race of each meeting, its prize money and runners. The model only prices horses this card names.
import { z } from 'zod';
import { log } from '../log.js';
import type { Runner } from './race-post.js';

export type CardRace = {
  name: string;
  date: string;
  course: string;
  raceNo: number;
  prize: number;
  horses: string[];
};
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

const textOf = (html: string) =>
  html
    .replace(/<[^>]*>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ');

// HACK(hkjc): OBSERVED 2026-11-13 — a card heads "Race 7 - THE PANASONIC CUP (HANDICAP) Saturday, November 14,
// 2026, Sha Tin, … Prize Money: $2,840,000", horses link with horseid=, stand-bys after a standbylist block. See specs/005-x-growth/spec.md FR-025.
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
      `Race (\\d+) - (.+?) \\w+day, ${MONTHS[m - 1]} ${d}, ${y}, ${COURSES[course]}`,
    ),
  );
  const prize = text.match(/Prize Money: \$([\d,]+)/);
  if (!head || !prize) return null; // another day's card: the site shows the next meeting instead
  const starters = html.split('standbylist"')[0]!; // stand-by horses follow the field and may never start
  const horses = [
    ...new Set(
      [...starters.matchAll(/horseid=[^"]*"[^>]*>([^<]+)</gi)].map((h) =>
        titleCase(h[1]!),
      ),
    ),
  ];
  return {
    name: titleCase(head[2]!),
    date,
    course: COURSES[course],
    raceNo: Number(head[1]),
    prize: Number(prize[1]!.replaceAll(',', '')),
    horses,
  };
}

// The richest race of the weekend's meetings; null when no card for those days can be read.
export async function biggestRace(
  readHtml: HtmlReader,
  days: readonly string[],
): Promise<CardRace | null> {
  const races = await racesOn(readHtml, days);
  return races.sort((a, b) => b.prize - a.prize)[0] ?? null;
}

// "The Erica Handicap" and "erica handicap" → "erica": what is left once the race's class words go.
const raceKey = (name: string) =>
  name
    .toLowerCase()
    .replace(/\b(the|handicap|hcp|race)\b/g, '')
    .replace(/[^a-z0-9]/g, '');

// The card race an odds answer's event names ("Erica Handicap"); null when no meeting of those days has it.
export async function findRace(
  readHtml: HtmlReader,
  days: readonly string[],
  event: string,
): Promise<CardRace | null> {
  const key = raceKey(event);
  if (key.length < 4) return null;
  const races = await racesOn(readHtml, days);
  return (
    races.find((race) => {
      const own = raceKey(race.name);
      return own.length >= 4 && (own === key || key.includes(own));
    }) ?? null
  );
}

// Every race of those days' meetings at both courses; a card that can't be read is skipped.
async function racesOn(
  readHtml: HtmlReader,
  days: readonly string[],
): Promise<CardRace[]> {
  const races: CardRace[] = [];
  for (const date of days)
    for (const course of Object.keys(COURSES) as Array<keyof typeof COURSES>) {
      const first = await readCard(readHtml, date, course, 1);
      if (!first) continue;
      races.push(first.race);
      for (const no of first.raceNos.filter((n) => n > 1)) {
        const card = await readCard(readHtml, date, course, no);
        if (card) races.push(card.race);
      }
    }
  return races;
}

const RaceAnswer = z.object({
  runners: z
    .array(z.object({ horse: z.string().max(40), odds: z.string().max(12) }))
    .max(20),
});

// The prices a race answer (race.v2) gives for horses the card names, each once; [] when it can't be read.
export function runnersOnCard(text: string, horses: readonly string[]): Runner[] {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  let raw: unknown = null;
  try {
    raw = start >= 0 ? JSON.parse(text.slice(start, end + 1)) : null;
  } catch {
    log('info', 'race answer not JSON', {
      event: 'race.unreadable',
      answer_chars: text.length,
    });
    return []; // no prices, as the race post has always read it
  }
  const parsed = RaceAnswer.safeParse(raw);
  if (!parsed.success) return [];
  const byName = new Map(horses.map((h) => [h.toLowerCase(), h]));
  const seen = new Set<string>();
  return parsed.data.runners.flatMap((r) => {
    const horse = byName.get(r.horse.trim().toLowerCase());
    if (!horse || seen.has(horse)) return [];
    seen.add(horse);
    return [{ horse, odds: r.odds }];
  });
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
