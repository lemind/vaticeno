import assert from 'node:assert/strict';
import { test } from 'node:test';
import { confirmedBy, keyWords } from './event-check.js';
import { averaged } from '../bot/odds-format.js';
import { weightedLength, X_MAX_CHARS } from '../replies/templates.js';
import { eventPostText } from './event-post.js';
import { sameEvent } from './event-run.js';
import { posterPrompt } from './event-image.js';

const EVENT = {
  name: 'Crystal Palace vs Liverpool',
  date: '2026-11-08',
  place: 'Selhurst Park, London',
};

test('an event counts only when two different sites give its name and its date', () => {
  assert.deepEqual(keyWords(EVENT.name), ['crystal', 'palace', 'liverpool']);
  const bbc = {
    url: 'https://www.bbc.co.uk/sport/x',
    text: 'Crystal Palace v Liverpool, Sunday 8 November, 14:00',
  };
  const sky = {
    url: 'https://www.skysports.com/y',
    text: 'Palace host Liverpool at Crystal Palace on Nov 8th',
  };
  const bbcAgain = { url: 'https://bbc.co.uk/other', text: bbc.text };
  const wrongDay = {
    url: 'https://example.com/z',
    text: 'Crystal Palace vs Liverpool on 9 November',
  };
  assert.deepEqual(confirmedBy(EVENT, [bbc, sky]), ['bbc.co.uk', 'skysports.com']);
  assert.deepEqual(
    confirmedBy(EVENT, [bbc, bbcAgain]),
    ['bbc.co.uk'],
    'one site twice is one source',
  );
  assert.deepEqual(
    confirmedBy(EVENT, [bbc, wrongDay]),
    ['bbc.co.uk'],
    'a different date does not confirm',
  );
});

test('the event post is the template with the odds, and refuses a slot carrying a link or a handle', () => {
  const odds = {
    lines: averaged([
      { name: 'Crystal Palace', prices: [4, 4] },
      { name: 'Liverpool', prices: [2, 2] },
      { name: 'Draw', prices: [3.5, 3.5] },
    ]),
    exact: false,
    event: 'Crystal Palace v Liverpool',
  };
  assert.equal(
    eventPostText(EVENT, odds, () => 0),
    'Crystal Palace vs Liverpool is scheduled for Sun 8 Nov at Selhurst Park, London.\n\n' +
      'Odds: Liverpool 1:1 (2.00) · Draw 5:2 (3.50) · Crystal Palace 3:1 (4.00)\n\n' +
      'Have a call? Tag Vaticeno before it starts.',
  );
  assert.equal(eventPostText({ ...EVENT, name: 'Final @UEFA' }, odds), null);
  assert.equal(eventPostText({ ...EVENT, place: 'see bbc.com' }, odds), null);
  assert.equal(
    eventPostText(EVENT, { ...odds, lines: odds.lines.slice(0, 1) }),
    null,
    'one priced outcome is no odds',
  );
  // A full field still fits the one post: fewer runners named, shorter names.
  const field = averaged(
    Array.from({ length: 14 }, (_, i) => ({
      name: `Runner With A Long Name ${i}`,
      prices: [3 + i, 3.2 + i],
    })),
  );
  const race = eventPostText(
    { name: 'Tokyo Daishoten', date: '2026-12-29', place: 'Oi Racecourse, Tokyo' },
    { ...odds, lines: field },
  );
  assert.ok(race && weightedLength(race) <= X_MAX_CHARS && /rest /.test(race));
  // Five or six outcomes (an awards shortlist) fit too, whichever closing is drawn (review 2026-12-26).
  const oscars = {
    name: 'Oscars: Best Picture',
    date: '2027-03-14',
    place: 'Dolby Theatre, Los Angeles',
  };
  for (const n of [5, 6])
    for (const r of [0, 0.4, 0.9]) {
      const shortlist = averaged(
        Array.from({ length: n }, (_, i) => ({
          name: `Candidate Name ${i}`,
          prices: [2 + i, 2.2 + i],
        })),
      );
      const text = eventPostText(oscars, { ...odds, lines: shortlist }, () => r);
      assert.ok(
        text && weightedLength(text) <= X_MAX_CHARS,
        `${n} outcomes, closing ${r}`,
      );
    }
});

test('the odds count only for the confirmed event', () => {
  assert.ok(sameEvent('Crystal Palace vs Liverpool', 'Crystal Palace v Liverpool'));
  assert.ok(sameEvent('Manchester City vs Arsenal', 'Man City v Arsenal'));
  assert.ok(sameEvent('Tokyo Daishoten', 'Tokyo Daishoten (G1)'));
  assert.ok(!sameEvent('Crystal Palace vs Liverpool', 'Liverpool v Arsenal'));
  assert.ok(!sameEvent('Tokyo Daishoten', 'Arima Kinen'));
  assert.ok(!sameEvent('Tokyo Daishoten', ''));
});

test('the poster sells the event: its name, date and place, flags or colours, no crest or real face', () => {
  const prompt = posterPrompt('football', {
    name: 'England vs "Serbia"',
    date: '2026-11-14',
    place: 'Wembley, London',
  });
  assert.match(prompt, /football/);
  assert.match(
    prompt,
    /"England vs Serbia" as the title, then "SAT 14 NOV", then "Wembley, London"/,
  );
  assert.match(prompt, /national flag or its team colours/);
  assert.match(prompt, /no club crests, logos/);
  assert.match(prompt, /recognisable real person/);
  assert.doesNotMatch(prompt, /Vaticeno/);
  const event = { name: 'England vs Serbia', date: '2026-11-14', place: 'Wembley' };
  assert.notEqual(
    posterPrompt('football', event, () => 0),
    posterPrompt('football', event, () => 0.99),
    'a different style and colour scheme each time',
  );
});
