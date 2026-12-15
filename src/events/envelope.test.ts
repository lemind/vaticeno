// The shared envelope cases (fixtures/events/envelopes.json): Node and Python readers must read and reject the same
// ones; stats/tests/test_contract.py runs the Python half.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { OUTCOMES } from '../db/schema.js';
import { EnvelopeSchema } from './envelope.js';
import { DB_EVENT_FACTS } from './record.js';

const cases = JSON.parse(
  readFileSync(
    new URL('../../fixtures/events/envelopes.json', import.meta.url),
    'utf8',
  ),
) as {
  outcomes: string[];
  readable: Record<string, unknown>;
  rejected: Record<string, unknown>;
  factsRejected: Record<
    string,
    { type: keyof typeof DB_EVENT_FACTS; facts: unknown }
  >;
};

// A new outcome changes this list, so the Python reader's copy (stats/projection.py OUTCOMES) changes with it.
test('envelope: the outcomes both runtimes count', () => {
  assert.deepEqual([...OUTCOMES], cases.outcomes);
});

for (const [name, envelope] of Object.entries(cases.readable))
  test(`envelope: readable: ${name}`, () => {
    const parsed = EnvelopeSchema.safeParse(envelope);
    assert.ok(parsed.success, parsed.error?.message);
    const facts = DB_EVENT_FACTS[parsed.data.type as keyof typeof DB_EVENT_FACTS];
    // A db type's facts are what recordEvent writes; stake facts come from the Python settler.
    if (facts) assert.ok(facts.safeParse(parsed.data.facts).success, name);
  });

for (const [name, envelope] of Object.entries(cases.rejected))
  test(`envelope: rejected: ${name}`, () => {
    assert.equal(EnvelopeSchema.safeParse(envelope).success, false);
  });

// Facts the statistics reader refuses: the writer's own schema must refuse them too, or the two drift apart.
for (const [name, envelope] of Object.entries(cases.factsRejected))
  test(`envelope: facts rejected: ${name}`, () => {
    assert.ok(EnvelopeSchema.safeParse(envelope).success, 'a readable envelope');
    assert.equal(
      DB_EVENT_FACTS[envelope.type].safeParse(envelope.facts).success,
      false,
    );
  });
