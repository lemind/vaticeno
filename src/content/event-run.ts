// The bot's own event post (spec 005 US3a): a topic drawn by weight, in season, a model with web search proposes the nearest
// big event, two pages the code reads confirm it, bookmakers price it (FR-021a), and a fixed template says it. Every
// day, only in a free own-post slot; at most three topics, then nothing that day.
import { and, desc, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { lookUpOdds, type OddsLookup, OddsUnavailable } from '../bot/odds.js';
import { feedPosts } from '../db/schema.js';
import { type CallCost, LlmSchemaError } from '../llm/client.js';
import { keyWords } from './event-check.js';
import { loadInstruction } from '../llm/instructions.js';
import { log } from '../log.js';
import { captureError, errorText } from '../observe.js';
import type { PageFetcher } from '../resolve/fetch.js';
import { X_POST_CREATE_USD } from '../x/prices.js';
import {
  confirmedBy,
  pageCheck,
  type FoundEvent,
  type ReadPage,
} from './event-check.js';
import { eventPostText, eventSentence, type EventOdds } from './event-post.js';
import type { OriginalDeps } from './original-run.js';
import { saveCosts } from './quote.js';
import { markPosted, recordPostFailure, reserveSlot, utcDay } from './slots.js';
import { overSpendCap, recordFeedPost } from './spend.js';
import { pickWeighted, TOPICS, type Topic } from './topics.js';

const RACE_TOPIC = 'hk-racing'; // src/content/race-run.ts; not imported, since race-run imports this file

export type EventDeps = OriginalDeps & {
  fetchPage: PageFetcher;
  // The poster (FR-024): null, or a throw, means the post goes out as text.
  makePoster?: (topicId: string, event: FoundEvent) => Promise<Buffer | null>;
};
export type EventRunResult =
  | { done: 'cap_reached' | 'slot_taken' | 'logged' | 'posted' }
  | { done: 'failed'; error: string }
  // `why`: one plain line per topic tried, for the owner's failure email.
  | { done: 'no_event'; why: string[] };

const MAX_TOPICS = 3;
const MAX_PAGES = 4;
const DAY_MS = 86_400_000;
// The event's window: 3 to 10 days ahead (FR-019).
const FROM_DAYS = 3;
const TO_DAYS = 10;
// An event found without odds is not looked up again for this long (FR-021a).
const SKIP_DAYS = 3;

const Answer = z.union([
  z.object({ found: z.literal(false) }),
  z.object({
    found: z.literal(true),
    name: z.string().min(3).max(80),
    date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    place: z.string().max(60),
  }),
]);

type EventPayload = { topic: string; name: string; date: string };

export async function runEventPost(
  deps: EventDeps,
  now: Date,
  random: () => number = Math.random,
): Promise<EventRunResult> {
  if (await overSpendCap(deps, now)) return { done: 'cap_reached' };
  const day = utcDay(now);
  // Checked before any paid search: a queued post, the digest or the record already took today (FR-009).
  const [taken] = await deps.db
    .select({ id: feedPosts.id })
    .from(feedPosts)
    .where(
      and(
        eq(feedPosts.capGroup, 'original'),
        eq(feedPosts.day, day),
        inArray(feedPosts.status, ['reserved', 'posted']),
      ),
    )
    .limit(1);
  if (taken) return { done: 'slot_taken' };

  const past = await deps.db
    .select({
      payload: feedPosts.payload,
      status: feedPosts.status,
      createdAt: feedPosts.createdAt,
    })
    .from(feedPosts)
    .where(eq(feedPosts.kind, 'event'))
    .orderBy(desc(feedPosts.createdAt));
  const rows = past.flatMap((r) => {
    const payload = r.payload as EventPayload | null;
    // The weekly race is not a drawn topic.
    return payload && payload.topic !== RACE_TOPIC ? [{ ...r, payload }] : [];
  });
  const key = (p: { name: string; date: string }) =>
    `${p.name.toLowerCase()}|${p.date}`;
  // Posted, or given up for want of odds in the last few days (FR-021a): not searched and priced again. Bookmakers
  // may open a market later, so an unpriced event is looked at again once SKIP_DAYS have passed.
  const skipSince = now.getTime() - SKIP_DAYS * DAY_MS;
  const seen = new Map(
    rows
      .filter((r) => r.status !== 'skipped' || r.createdAt.getTime() >= skipSince)
      .map((r) => [key(r.payload), r.status] as const),
  );
  const last = rows.find((r) => r.status !== 'skipped');
  const tried = new Set<string>(last ? [last.payload.topic] : []); // never the last topic again

  const why: string[] = [];
  for (let i = 0; i < MAX_TOPICS; i++) {
    const open = TOPICS.filter(
      (t) => t.months.includes(now.getUTCMonth() + 1) && !tried.has(t.id),
    );
    const topic = pickWeighted(open, random());
    if (!topic) break;
    tried.add(topic.id);
    const found = await findEvent(deps, topic, now);
    if (!found) {
      why.push(`${topic.id}: the search found no event 3–10 days ahead`);
      continue;
    }
    const { event, urls, searched } = found;
    const named = `${topic.id}: ${event.name} (${event.date})`;
    if (seen.has(key(event))) {
      why.push(
        `${named}: ${seen.get(key(event)) === 'skipped' ? 'already found without odds' : 'already posted'}`,
      );
      continue;
    }
    // The free checks before any page read or paid call: a slot with a link or a handle is never posted.
    if (!eventSentence(event)) {
      why.push(`${named}: a slot the post template refuses`);
      continue;
    }
    let { pages, unread } = await readPages(deps, urls);
    let hosts = confirmedBy(event, pages);
    // HACK(gemini): OBSERVED 2026-11-17/18 — grounding redirect links often fail to open, so a topic's links
    // confirm one site; one search of our own is read too. See specs/005-x-growth/spec.md FR-020.
    // REVISIT: if the unread reasons in feed.event_unconfirmed logs stop naming vertexaisearch, drop this.
    if (hosts.length < 2 && !searched) {
      const more = (await searchSourcesOrNone(deps, event)).filter(
        (u) => !urls.includes(u),
      );
      const extra = await readPages(deps, more.slice(0, MAX_PAGES));
      pages = [...pages, ...extra.pages];
      unread = [...unread, ...extra.unread];
      hosts = confirmedBy(event, pages);
    }
    if (hosts.length < 2) {
      log('info', 'event not confirmed by two sites', {
        event: 'feed.event_unconfirmed',
        topic: topic.id,
        name: event.name,
        date: event.date,
        hosts,
        pages: pages.map((p) => pageCheck(event, p)),
        unread,
      });
      why.push(
        `${named}: confirmed by ${hosts.length ? hosts.join(', ') : 'no site'}, two needed` +
          (unread.length ? `; unreadable: ${unread.join('; ')}` : ''),
      );
      continue;
    }
    // An event nobody takes bets on is not posted: there is nothing to stake on it (owner 2026-12-26).
    const odds = await eventOdds(deps, event, now);
    if ('why' in odds) {
      why.push(`${named}: ${odds.why}`);
      if (odds.remember) {
        await skipEvent(deps, now, {
          topic: topic.id,
          name: event.name,
          date: event.date,
        });
        seen.set(key(event), 'skipped');
      }
      continue;
    }
    const text = eventPostText(event, odds, random);
    if (!text) {
      why.push(`${named}: too long for the post template`);
      continue;
    }
    return publish(deps, now, text, event, {
      topic: topic.id,
      name: event.name,
      date: event.date,
    });
  }
  log('info', 'no event post today', { event: 'feed.no_event', tried: [...tried] });
  return { done: 'no_event', why };
}

// One grounded call. The URLs are the search's own, never the model's claims.
async function findEvent(
  deps: EventDeps,
  topic: Topic,
  now: Date,
): Promise<{ event: FoundEvent; urls: string[]; searched: boolean } | null> {
  const from = utcDay(new Date(now.getTime() + FROM_DAYS * DAY_MS));
  const to = utcDay(new Date(now.getTime() + TO_DAYS * DAY_MS));
  const costs: CallCost[] = [];
  try {
    const answer = await deps.llm.groundedAnswer({
      model: deps.answerModel,
      instructionVersion: 'event.v1',
      system: loadInstruction('event.v1'),
      input: JSON.stringify({
        topic: topic.name,
        examples: topic.events,
        today: utcDay(now),
        from,
        to,
      }),
    });
    costs.push(...answer.costs);
    const start = answer.text.indexOf('{');
    const end = answer.text.lastIndexOf('}');
    const parsed = Answer.safeParse(
      start >= 0 ? JSON.parse(answer.text.slice(start, end + 1)) : null,
    );
    if (!parsed.success || !parsed.data.found) return null;
    const { name, date, place } = parsed.data;
    if (date < from || date > to) return null; // the window is the code's, not the model's
    const event = { name, date, place };
    // The proposer often answers from memory with no links (2026-11-08), so the pages come from a search of our own.
    if (answer.urls.length < 2) {
      const urls = [
        ...new Set([...answer.urls, ...(await searchSources(deps, event))]),
      ];
      return { event, urls: urls.slice(0, MAX_PAGES), searched: true };
    }
    return { event, urls: answer.urls.slice(0, MAX_PAGES), searched: false };
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof LlmSchemaError) return null;
    throw error; // an outage fails the run; nothing is posted
  } finally {
    await saveCosts(deps, costs);
  }
}

// The odds command's lookup (spec 006) for the event, its cost a feed cost (FR-023). An outage fails the run, as
// in findEvent. Anything but two bookmakers' prices for this very event is a reason; `remember`: no bookmaker
// prices it, so it is never looked up again (FR-021a).
async function eventOdds(
  deps: EventDeps,
  event: FoundEvent,
  now: Date,
): Promise<EventOdds | { why: string; remember: boolean }> {
  let costs: CallCost[] = [];
  try {
    const where = event.place ? ` at ${event.place}` : '';
    const found = await lookUpOdds(
      deps,
      {
        prediction: null,
        conversation: [`user: ${event.name}, ${event.date}${where}`],
        request: 'odds',
        today: utcDay(now),
      },
      now,
    );
    costs = found.costs;
    log('info', 'event odds looked up', {
      event: 'feed.event_odds',
      name: event.name,
      date: event.date,
      outcome: found.outcome,
      priced_event: found.priced?.event ?? null,
    });
    if (found.outcome === 'odds') {
      if (!found.priced) return ODDS_REASONS.no_prices;
      if (found.priced.exact)
        return {
          why: 'one source prices it, two bookmakers needed',
          remember: false,
        };
      if (!sameEvent(event.name, found.priced.event))
        return {
          why: `the odds found are for "${found.priced.event}"`,
          remember: false,
        };
      return found.priced;
    }
    return ODDS_REASONS[found.outcome];
  } catch (error) {
    if (error instanceof OddsUnavailable) costs = error.costs;
    if (error instanceof LlmSchemaError) {
      costs = error.costs; // a malformed answer gives the topic up, as in findEvent
      return { why: 'the odds answer could not be read', remember: false };
    }
    throw error;
  } finally {
    await saveCosts(
      deps,
      costs.map((cost) => ({ ...cost, operation: 'feed_model' as const })),
    );
  }
}

const ODDS_REASONS: Record<
  Exclude<OddsLookup['outcome'], 'odds'>,
  { why: string; remember: boolean }
> = {
  no_prices: { why: 'no bookmaker prices it', remember: true },
  live: { why: 'already under way', remember: true },
  unchecked: { why: 'the odds search did not run', remember: false },
  no_event: { why: 'the odds search named no event', remember: false },
};

// The odds are for the confirmed event: every key word of one name begins a word of the other ("Man City" and
// "Manchester City"), either way round.
export function sameEvent(confirmed: string, priced: string): boolean {
  const a = keyWords(confirmed);
  const b = keyWords(priced);
  const within = (xs: string[], ys: string[]) =>
    xs.every((x) => ys.some((y) => y.startsWith(x) || x.startsWith(y)));
  return a.length > 0 && b.length > 0 && (within(a, b) || within(b, a));
}

// An event given up for want of odds, kept so it is never searched and priced again; it holds no slot.
async function skipEvent(
  deps: EventDeps,
  now: Date,
  payload: EventPayload,
): Promise<void> {
  await deps.db.insert(feedPosts).values({
    kind: 'event',
    status: 'skipped',
    day: utcDay(now),
    slot: null,
    payload,
  });
}

// Our own grounded search for pages about one event; its cost is saved here, whatever happens.
async function searchSources(deps: EventDeps, event: FoundEvent): Promise<string[]> {
  const search = await deps.llm.groundedSearch({
    model: deps.normalizerModel,
    instructionVersion: 'event-sources.v1',
    system: loadInstruction('event-sources.v1'),
    input: JSON.stringify(event),
  });
  await saveCosts(deps, search.costs);
  return search.urls;
}

// The second chance's search: a malformed answer skips it, as one in findEvent skips the topic; an outage still fails the run.
async function searchSourcesOrNone(
  deps: EventDeps,
  event: FoundEvent,
): Promise<string[]> {
  try {
    return await searchSources(deps, event);
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof LlmSchemaError) return [];
    throw error;
  }
}

const hostOf = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return 'a malformed link';
  }
};

async function readPages(
  deps: EventDeps,
  urls: readonly string[],
): Promise<{ pages: ReadPage[]; unread: string[] }> {
  const pages: ReadPage[] = [];
  const unread: string[] = [];
  for (const url of urls) {
    try {
      const page = await deps.fetchPage(url);
      pages.push({ url: page.url, text: page.text });
    } catch (error) {
      // A page that cannot be read does not count (FR-020). The URL is dropped: a search redirect hides the reason.
      unread.push(String(error).replace(url, hostOf(url)).slice(0, 200));
    }
  }
  return { pages, unread };
}

// Reserved before posting and never retried (INIT_SPEC §6.7), in the day's own-post slot.
async function publish(
  deps: EventDeps,
  now: Date,
  text: string,
  event: FoundEvent,
  payload: EventPayload,
): Promise<EventRunResult> {
  if (deps.dryRun) {
    log('info', 'feed dry run: would post an event', {
      event: 'feed.dry_run_event',
      ...payload,
    });
    return { done: 'logged' };
  }
  const slot = await reserveSlot(deps.db, {
    kind: 'event',
    day: utcDay(now),
    payload,
  });
  if (!slot) return { done: 'slot_taken' };
  const image = await poster(deps, payload.topic, event);
  let postedId: string;
  try {
    postedId = (await deps.postText(text, image ?? undefined)).id;
  } catch (error) {
    await recordPostFailure(deps.db, slot.id, error);
    captureError(error, { event: 'feed.event_failed', ...payload });
    return { done: 'failed', error: errorText(error) };
  }
  await markPosted(deps.db, slot.id, postedId);
  await recordFeedPost(deps, X_POST_CREATE_USD);
  log('info', 'event posted', {
    event: 'feed.event_posted',
    posted_id: postedId,
    ...payload,
  });
  return { done: 'posted' };
}

async function poster(
  deps: EventDeps,
  topicId: string,
  event: FoundEvent,
): Promise<Buffer | null> {
  if (!deps.makePoster) return null;
  try {
    return await deps.makePoster(topicId, event);
  } catch (error) {
    log('info', 'no poster; posting the text alone', {
      event: 'feed.poster_failed',
      error: String(error),
    });
    return null;
  }
}
