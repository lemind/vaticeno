// k6 run -e TARGET=http://stub.localhost:8080 load/k6/burst.js — mention bursts through the stub (spec 012 T1242):
// BURSTS bursts of SIZE mentions at RATE a second, INTERVAL seconds apart; then waits until the bot has answered them.
import http from 'k6/http';
import { check, fail, sleep } from 'k6';
import { Trend } from 'k6/metrics';

const TARGET = __ENV.TARGET || 'http://stub.localhost:8080';
const BURSTS = Number(__ENV.BURSTS || 5);
const SIZE = Number(__ENV.SIZE || 100);
const RATE = Number(__ENV.RATE || 50);
const INTERVAL = Number(__ENV.INTERVAL || 30);
const DRAIN_TIMEOUT = Number(__ENV.DRAIN_TIMEOUT || 600);
const SETTLE_TIMEOUT = 90; // more than one bot poll (POLL_INTERVAL_SEC, 60 s by default)

const drainTime = new Trend('mentions_drain_time', true);

// The stub is the only target: a run aimed anywhere else could reach X (as load/guard.py refuses for Locust).
const authority = TARGET.replace(/^https?:\/\//, '').split('/')[0];
const host = authority.split(':')[0];
if (authority.includes('@') || !(host === 'localhost' || host === '127.0.0.1' || host.endsWith('.localhost')))
  fail(`${TARGET} is not local: bursts go to the local cluster's stub only`);

export const options = {
  scenarios: { bursts: { executor: 'per-vu-iterations', vus: 1, iterations: BURSTS, maxDuration: '2h' } },
  setupTimeout: `${SETTLE_TIMEOUT + 30}s`,
  teardownTimeout: `${DRAIN_TIMEOUT + 30}s`,
  thresholds: { checks: ['rate==1'] }, // a failed check fails the run's exit code, not only its summary
};

function stats(after) {
  return http.get(`${TARGET}/stats?after=${after}`).json();
}

// Only this run's mentions count: every one is released after `after`, the newest id when the run starts (a string:
// a JSON number past 2^53 is rounded, and would hide the run's first mentions).
// A fresh stub holds one mention of its own until the bot's first poll (load/stub/app.py): one poll is waited out.
export function setup() {
  const deadline = Date.now() + SETTLE_TIMEOUT * 1000;
  let before = stats(0);
  while (before.mentions_pending > 0 && Date.now() < deadline) {
    sleep(5);
    before = stats(0);
  }
  if (before.mentions_pending > 0) fail(`the stub still holds ${before.mentions_pending} mentions the bot has not read`);
  return { after: before.last_id, started: Date.now() };
}

export default function () {
  const res = http.post(`${TARGET}/inject`, JSON.stringify({ count: SIZE, rate: RATE }), {
    headers: { 'content-type': 'application/json' },
  });
  check(res, { 'burst queued': (r) => r.status === 200 });
  sleep(INTERVAL);
}

// One reply per mention (constitution VI): done when every mention sent has its reply; a second reply to any is a fail.
export function teardown(data) {
  const sent = BURSTS * SIZE;
  const deadline = Date.now() + DRAIN_TIMEOUT * 1000;
  let now = stats(data.after);
  while (now.mentions_answered < sent && Date.now() < deadline) {
    sleep(5);
    now = stats(data.after);
  }
  if (now.mentions_answered === sent) drainTime.add(Date.now() - data.started); // from the first burst, sleeps included
  check(now, {
    'every mention answered': (s) => s.mentions_released === sent && s.mentions_answered === sent,
    'none answered twice': (s) => s.extra_replies === 0,
  });
  console.log(`answered ${now.mentions_answered} of ${sent}, extra replies ${now.extra_replies}`);
}
