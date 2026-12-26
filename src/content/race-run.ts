// The weekly Hong Kong race post (spec 005 FR-025, owner 2026-11-13): every weekend's biggest race at Sha Tin or
// Happy Valley, with the five shortest prices and a range for the rest. Friday, Saturday as the retry; once a weekend.
import { and, eq, sql } from 'drizzle-orm';
import { feedPosts } from '../db/schema.js';
import { type CallCost, LlmSchemaError } from '../llm/client.js';
import { log } from '../log.js';
import { captureError, errorText } from '../observe.js';
import { X_POST_CREATE_USD } from '../x/prices.js';
import { posterDate, racePosterPrompt } from './event-image.js';
import type { EventDeps } from './event-run.js';
import {
  biggestRace,
  askRacePrices,
  readHtml,
  type CardRace,
  type HtmlReader,
} from '../feeds/hkjc.js';
import {
  posterMatches,
  type PosterText,
  priced,
  racePostText,
  restLine,
  TOP,
  type FoundRace,
  type PricedRunner,
  type Runner,
} from './race-post.js';
import { saveCosts } from './quote.js';
import { markPosted, recordPostFailure, reserveSlot, utcDay } from './slots.js';
import { overSpendCap, recordFeedPost } from './spend.js';

export type RaceDeps = EventDeps & {
  // The poster from a finished prompt: null, or a throw, means the post goes out as text.
  drawPoster?: (prompt: string) => Promise<Buffer | null>;
  // The poster's text as drawn, read back before it is posted (FR-025a); a throw means unchecked.
  readPoster?: (png: Buffer) => Promise<PosterText>;
  readHtml?: HtmlReader; // the race cards; tests pass their own
};
export type RaceRunResult = {
  done:
    'cap_reached' | 'already_posted' | 'no_race' | 'logged' | 'posted' | 'failed';
  error?: string; // why X refused the post, when done is 'failed'
  why?: string; // why there is no race post, when done is 'no_race'
};

export const RACE_TOPIC = 'hk-racing';
const DAY_MS = 86_400_000;

// The coming Saturday and Sunday, at most three days ahead: Friday → both, Saturday → Sunday.
export function weekendDays(now: Date): string[] {
  const days: string[] = [];
  for (let ahead = 1; ahead <= 3; ahead++) {
    const day = new Date(now.getTime() + ahead * DAY_MS);
    if (day.getUTCDay() === 6 || day.getUTCDay() === 0) days.push(utcDay(day));
  }
  return days;
}

export async function runRacePost(
  deps: RaceDeps,
  now: Date,
  random: () => number = Math.random,
): Promise<RaceRunResult> {
  if (await overSpendCap(deps, now)) return { done: 'cap_reached' };
  const days = weekendDays(now);
  // Once a weekend: any row of Friday's, posted or not, stops Saturday's retry (a failed post is never retried).
  const [posted] = await deps.db
    .select({ id: feedPosts.id })
    .from(feedPosts)
    .where(
      and(
        eq(feedPosts.kind, 'event'),
        sql`${feedPosts.payload}->>'topic' = ${RACE_TOPIC}`,
        sql`${feedPosts.payload}->>'date' >= ${utcDay(now)}`,
      ),
    )
    .limit(1);
  if (posted || !days.length) return { done: 'already_posted' };

  // The race and its horses come from the Jockey Club's own card, read by the code; the model only prices them.
  const card = await biggestRace(deps.readHtml ?? readHtml, days);
  if (!card) return noRace('no race card for the weekend', { days });
  const race: FoundRace = { ...card, runners: await priceRace(deps, card) };
  const field = priced(race.runners);
  if (field.length < TOP)
    return noRace('race not priced', {
      name: race.name,
      date: race.date,
      priced: field.length,
    });
  if (!racePostText(race, field, false))
    return noRace('race post does not fit', { name: race.name });
  const rest = restLine(field);
  const board = [
    ...field.slice(0, TOP).map((r) => `${r.horse} ${r.odds}`),
    ...(rest ? [rest] : []),
  ];
  return publish(
    deps,
    now,
    race,
    field,
    racePosterPrompt(race, board, random),
    { title: [race.name, posterDate(race.date), race.course.toUpperCase()], board },
    {
      topic: RACE_TOPIC,
      name: race.name,
      date: race.date,
    },
  );
}

function noRace(message: string, fields: Record<string, unknown>): RaceRunResult {
  log('info', message, { event: 'feed.no_race', ...fields });
  return { done: 'no_race', why: message };
}

// One grounded call for the card's horses; a horse the card does not name is dropped.
async function priceRace(deps: RaceDeps, card: CardRace): Promise<Runner[]> {
  const costs: CallCost[] = [];
  try {
    const { answer, runners } = await askRacePrices(
      deps.llm,
      deps.answerModel,
      card,
    );
    costs.push(...answer.costs);
    // No search behind it: prices from the model's memory are never posted (spec 006 T620).
    if (!answer.searched) {
      log('info', 'race prices had no search', {
        event: 'feed.race_unsearched',
        race: card.name,
      });
      return [];
    }
    return runners;
  } catch (error) {
    if (error instanceof LlmSchemaError) return [];
    throw error; // an outage fails the run; nothing is posted
  } finally {
    await saveCosts(deps, costs);
  }
}

// A second slot when the day's own post is taken, so the weekly post is never crowded out (owner: every week);
// reserved before posting and never retried (INIT_SPEC §6.7).
async function publish(
  deps: RaceDeps,
  now: Date,
  race: FoundRace,
  field: readonly PricedRunner[],
  prompt: string,
  expected: PosterText,
  payload: { topic: string; name: string; date: string },
): Promise<RaceRunResult> {
  if (deps.dryRun) {
    log('info', 'feed dry run: would post the race', {
      event: 'feed.dry_run_race',
      ...payload,
    });
    return { done: 'logged' };
  }
  const slot = await reserveSlot(
    deps.db,
    { kind: 'event', day: utcDay(now), payload },
    1,
  );
  if (!slot) return { done: 'already_posted' };
  const image = await checkedPoster(deps, prompt, expected);
  // With no poster the odds go in the text; if that does not fit, the short text goes out alone.
  const withOdds = racePostText(race, field);
  // No poster, and the odds don't fit the text: nothing goes out that says "odds on the poster" without one.
  if (!image && !withOdds) {
    const error = new Error('no poster, and the odds do not fit the text');
    await recordPostFailure(deps.db, slot.id, error);
    log('info', 'race not posted: no poster and the odds do not fit', {
      event: 'feed.race_no_poster',
      ...payload,
    });
    return { done: 'failed', error: error.message };
  }
  const text = (!image && withOdds) || racePostText(race, field, false)!;
  let postedId: string;
  try {
    // An upload that fails sends the odds in the text, never "on the poster" with no poster.
    const textAlone = withOdds ?? undefined;
    postedId = (await deps.postText(text, image ?? undefined, textAlone)).id;
  } catch (error) {
    await recordPostFailure(deps.db, slot.id, error);
    captureError(error, { event: 'feed.race_failed', ...payload });
    return { done: 'failed', error: errorText(error) };
  }
  await markPosted(deps.db, slot.id, postedId);
  await recordFeedPost(deps, X_POST_CREATE_USD);
  log('info', 'race posted', {
    event: 'feed.race_posted',
    posted_id: postedId,
    ...payload,
  });
  return { done: 'posted' };
}

const POSTER_DRAWS = 2; // one redraw when the poster comes out wrong (FR-025a)

// HACK(gemini-image): OBSERVED 2026-12-25 — the Erica Handicap poster drew "Ensued 41:5" twice and "Rest 16:1--38-38:1".
// See specs/005-x-growth/spec.md FR-025a. REVISIT: when posters read back right for a season, or the image model changes.
// A poster whose text reads back as ours; null (the post goes out as text) when two draws come out wrong, or it
// cannot be drawn or read. Never odds that differ from the prices we found.
export async function checkedPoster(
  deps: Pick<RaceDeps, 'drawPoster' | 'readPoster'>,
  prompt: string,
  expected: PosterText,
): Promise<Buffer | null> {
  if (!deps.drawPoster || !deps.readPoster) return null;
  try {
    for (let draw = 1; draw <= POSTER_DRAWS; draw++) {
      const image = await deps.drawPoster(prompt);
      if (!image) return null;
      const drawn = await deps.readPoster(image);
      if (posterMatches(drawn, expected)) return image;
      log('info', 'poster came out wrong', {
        event: 'feed.poster_mismatch',
        draw,
        drawn,
        expected,
      });
    }
  } catch (error) {
    log('info', 'no poster; posting the text alone', {
      event: 'feed.poster_failed',
      error: String(error),
    });
  }
  return null;
}
