import assert from 'node:assert/strict';
import { test } from 'node:test';
import { racePosterPrompt } from './event-image.js';
import {
  oddsRatio,
  posterMatches,
  oddsText,
  priced,
  racePostText,
  restLine,
} from './race-post.js';
import { checkedPoster, weekendDays } from './race-run.js';
import {
  cachedReader,
  findRace,
  namesRace,
  parseCard,
  runnersOnCard,
} from '../feeds/hkjc.js';

const RACE = {
  name: 'Hong Kong Gold Cup',
  date: '2026-11-15',
  course: 'Sha Tin',
  runners: [
    { horse: 'Romantic Warrior', odds: '13/8' },
    { horse: 'Voyage Bubble', odds: '5.0' },
    { horse: 'Ka Ying Rising', odds: '9-2' },
    { horse: 'Golden Sixty', odds: '7/1' },
    { horse: 'California Spangle', odds: '8:1' },
    { horse: 'Lucky Sweynesse', odds: '12/1' },
    { horse: 'Beauty Eternal', odds: '33/1' },
    { horse: 'Nobody Knows', odds: 'SP' },
  ],
};

test('prices are read in any common form and written as N:M', () => {
  assert.equal(oddsRatio('5/1'), 5);
  assert.equal(oddsRatio('evens'), 1);
  assert.equal(oddsRatio('6.0'), 5); // the pool's decimal price includes the stake
  assert.equal(oddsRatio('SP'), null);
  assert.equal(oddsRatio('1.0'), null);
  assert.equal(oddsText(5), '5:1');
  assert.equal(oddsText(3.5), '7:2');
  assert.equal(oddsText(1.5), '3:2');
  assert.equal(oddsText(2.75), '11:4');
  assert.equal(oddsText(2.7), '27:10');
  assert.equal(oddsText(6.33), '6:1');
});

test('the five shortest prices are named and the rest is one range', () => {
  const field = priced(RACE.runners);
  assert.deepEqual(
    field.map((r) => `${r.horse} ${r.odds}`),
    [
      'Romantic Warrior 13:8',
      'Voyage Bubble 4:1',
      'Ka Ying Rising 9:2',
      'Golden Sixty 7:1',
      'California Spangle 8:1',
      'Lucky Sweynesse 12:1',
      'Beauty Eternal 33:1',
    ],
  );
  assert.equal(restLine(field), 'Rest 12:1–33:1');
  assert.equal(restLine(field.slice(0, 5)), null);
  const text = racePostText(RACE, field)!;
  assert.match(
    text,
    /^Hong Kong Gold Cup · Sha Tin\nSun 15 Nov, early odds:\nRomantic Warrior 13:8\n/,
  );
  assert.match(text, /Rest 12:1–33:1\n\nYour pick\? Tag Vaticeno before the off\.$/);
  assert.doesNotMatch(text, /[@#]|https?:/);
  // With a poster the odds are on it alone.
  assert.equal(
    racePostText(RACE, field, false),
    'Hong Kong Gold Cup · Sha Tin\nSun 15 Nov. Early odds on the poster.\n\nYour pick? Tag Vaticeno before the off.',
  );
  // Fewer than five priced runners: no post.
  assert.equal(racePostText(RACE, field.slice(0, 4)), null);
});

test('the poster spells the race, the day, the course and the board', () => {
  const prompt = racePosterPrompt(
    RACE,
    ['Romantic Warrior 13:8', 'Rest 12:1–33:1'],
    () => 0,
  );
  assert.match(prompt, /"Hong Kong Gold Cup"/);
  assert.match(prompt, /"SUN 15 NOV"/);
  assert.match(prompt, /"SHA TIN"/);
  assert.match(prompt, /"Romantic Warrior 13:8", "Rest 12:1–33:1"/);
});

test('the weekend is the coming Saturday and Sunday', () => {
  assert.deepEqual(weekendDays(new Date('2026-11-13T14:13:00Z')), [
    '2026-11-14',
    '2026-11-15',
  ]); // Friday
  assert.deepEqual(weekendDays(new Date('2026-11-14T11:13:00Z')), ['2026-11-15']); // Saturday
  assert.deepEqual(weekendDays(new Date('2026-11-10T11:13:00Z')), []); // Tuesday
});

test('a race card gives the race, its prize and its horses; another day gives nothing', () => {
  const html =
    '<td>Race 7 - THE PANASONIC CUP (HANDICAP)</td> <td>Saturday, November 14, 2026, Sha Tin, 16:00</td>' +
    '<td>Prize Money: $2,840,000, Rating: 100-80, Class 2</td>' +
    '<a href="Horse.aspx?horseid=HK_1" onclick="x">BEAUTY WAVES</a><a href="Horse.aspx?horseid=HK_2">ON THE WAY</a>' +
    '<div class="standbylist">Stand-by Starter<a href="Horse.aspx?horseid=HK_3">KOLACHI</a></div>';
  assert.deepEqual(parseCard(html, '2026-11-14', 'ST'), {
    name: 'The Panasonic Cup',
    date: '2026-11-14',
    course: 'Sha Tin',
    raceNo: 7,
    start: '2026-11-14T08:00:00.000Z', // 16:00 in Hong Kong
    prize: 2_840_000,
    horses: ['Beauty Waves', 'On The Way'],
  });
  assert.equal(parseCard(html, '2026-11-15', 'ST'), null);
  assert.equal(parseCard(html, '2026-11-14', 'HV'), null);
});

test('an odds answer names a race by its words, a sponsor in front allowed; a word inside another name never', () => {
  assert.ok(namesRace('Erica Handicap', 'Erica Handicap'));
  assert.ok(namesRace('the Erica (Class 2)', 'Erica Handicap'));
  assert.ok(namesRace('Hong Kong Cup', 'The Longines Hong Kong Cup'));
  assert.ok(namesRace('Chairman’s Sprint Prize', "Chairman'S Sprint Prize"));
  assert.ok(!namesRace('Justin Rose to win the Masters', 'Rose Handicap'));
  assert.ok(!namesRace('Atlanta United MLS Cup', 'Lantau Handicap'));
  assert.ok(!namesRace('Melbourne Cup', 'Melbourne Handicap'));
  assert.ok(!namesRace('Cup', 'The Longines Hong Kong Cup'));
  assert.ok(!namesRace('Sha Tin Race 3: the Erica Handicap', 'Sha Tin Handicap'));
});

test('a race is found on the card by name, the first meeting with it ends the reading, and pages are kept', async () => {
  const html =
    '<td>Race 3 - ERICA HANDICAP</td> <td>Saturday, December 26, 2026, Sha Tin, 13:30</td>' +
    '<td>Prize Money: $3,120,000</td><a href="Horse.aspx?horseid=HK_1">SERAPH GABRIEL</a>' +
    '<a href="Horse.aspx?horseid=HK_2">D&#39;ARTAGNAN</a>';
  const reads: string[] = [];
  const read = cachedReader(async (url: string) => {
    reads.push(url);
    if (url.includes('2026/12/26') && url.includes('Racecourse=ST')) return html;
    throw new Error('HTTP 404');
  });
  const days = ['2026-12-26', '2026-12-27'];
  const race = await findRace(read, days, 'Erica Handicap');
  assert.equal(race?.raceNo, 3);
  assert.deepEqual(race?.horses, ['Seraph Gabriel', "D'Artagnan"]);
  assert.equal(race?.start, '2026-12-26T05:30:00.000Z');
  assert.equal(reads.length, 1, 'found at the first meeting: no other card read');
  assert.equal(await findRace(read, days, 'Panasonic Cup'), null);
  assert.equal(
    reads.filter((u) => u.includes('2026/12/26&Racecourse=ST')).length,
    1,
    'kept',
  );
});

test('a race answer keeps card horses once each and reads nothing else', () => {
  const horses = ['Seraph Gabriel', 'Ensued'];
  assert.deepEqual(
    runnersOnCard(
      'Here: {"runners": [{"horse": "seraph gabriel", "odds": "1.5"}, {"horse": "Seraph Gabriel", "odds": "2.0"}, {"horse": "Nobody", "odds": "5/1"}]}',
      horses,
    ),
    [{ horse: 'Seraph Gabriel', odds: '1.5' }],
  );
  assert.deepEqual(runnersOnCard('no prices yet', horses), []);
  assert.deepEqual(runnersOnCard('{"runners": [', horses), []);
});

// Live 2026-12-25: the Erica Handicap poster drew "Ensued 41:5" twice and "Rest 16:1--38-38:1".
const expected = {
  title: ['Erica Handicap', 'SAT 26 DEC', 'SHA TIN'],
  board: ['Seraph Gabriel 3:5', "D'Artagnan 28:5", 'Rest 16:1–38:1'],
};

test('a poster reads as ours with case, spaces, quotes, dashes and columns aside; a repeat or a garble does not', () => {
  const read = (board: string[], title = expected.title) =>
    posterMatches({ title, board }, expected);
  assert.ok(read(['seraph gabriel 3 / 5', 'D’Artagnan 28:5', 'Rest 16:1 - 38:1']));
  assert.ok(
    read(['Rest 16:1–38:1', 'Seraph Gabriel 3:5', 'DArtagnan 28:5']),
    'two columns',
  );
  assert.ok(
    read(expected.board, ['ERICA', 'HANDICAP', 'SAT 26 DEC SHA TIN']),
    'lines broken otherwise',
  );
  assert.ok(!read([...expected.board, "D'Artagnan 28:5"]), 'repeated');
  assert.ok(
    !read(['Seraph Gabriel 3:5', "D'Artagnan 28:5", 'Rest 16:1--38-38:1']),
    'garbled',
  );
  assert.ok(
    !read(expected.board, ['Erica Handicp', 'SAT 26 DEC', 'SHA TIN']),
    'title misspelt',
  );
});

test('a wrong poster is redrawn once; wrong twice, unreadable or not drawn, the post goes out as text', async () => {
  const png = (n: number) => Buffer.from(`poster ${n}`);
  const wrong = { title: expected.title, board: ['wrong'] };
  const run = async (
    reads: Array<typeof expected | Error>,
    drawn: Array<Buffer | null> = [png(1), png(2)],
  ) => {
    let draws = 0;
    let readsDone = 0;
    const image = await checkedPoster(
      {
        drawPoster: async () => drawn[draws++] ?? null,
        readPoster: async () => {
          const read = reads[readsDone++]!;
          if (read instanceof Error) throw read;
          return read;
        },
      },
      'prompt',
      expected,
    );
    return { image: image?.toString() ?? null, draws };
  };
  assert.deepEqual(await run([expected]), { image: 'poster 1', draws: 1 });
  assert.deepEqual(await run([wrong, expected]), { image: 'poster 2', draws: 2 });
  assert.deepEqual(await run([wrong, wrong]), { image: null, draws: 2 });
  assert.deepEqual(await run([new Error('down')]), { image: null, draws: 1 });
  assert.deepEqual(await run([], [null]), { image: null, draws: 1 });
  assert.equal(
    await checkedPoster({ drawPoster: async () => png(1) }, 'prompt', expected),
    null,
  );
});
