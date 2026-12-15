// The shared envelope cases (fixtures/events/envelopes.json): Node and Python readers must read and reject the same
// ones; stats/tests/test_contract.py runs the Python half.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { EnvelopeSchema } from './envelope.js';
import { DB_EVENT_FACTS } from './record.js';

const cases = JSON.parse(
  readFileSync(
    new URL('../../fixtures/events/envelopes.json', import.meta.url),
    'utf8',
  ),
) as { readable: Record<string, unknown>; rejected: Record<string, unknown> };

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
