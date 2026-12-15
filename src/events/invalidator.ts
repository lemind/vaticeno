// The page-cache reader (spec 012 FR-1212, plan "invalidator.ts"): group `page-cache:v1`. A verdict or a correction
// drops its author's page key, after the ledger row commits. Claim pages need nothing: their keys carry the row
// version. A failed or lost delete (a crash just after the commit) costs at most the key's 30 s.
import type { KafkaJS } from '@confluentinc/kafka-javascript';
import { authorPageKey } from '../cache/page-cache.js';
import type { Cache } from '../cache/redis.js';
import type { Db } from '../db/client.js';
import type { Envelope } from './envelope.js';
import { consumeLog } from './kafka.js';
import { readEvent, type ReaderEffects } from './reader.js';

export const INVALIDATOR = 'page-cache:v1';

const DROPS_AUTHOR_PAGE = new Set(['claim.judged', 'claim.corrected']);

export function invalidateFor(cache: Cache): ReaderEffects {
  return {
    afterCommit: async (event: Envelope) => {
      const author = event.facts.authorXUserId;
      if (DROPS_AUTHOR_PAGE.has(event.type) && typeof author === 'string')
        await cache.del(authorPageKey(author));
    },
  };
}

export function runInvalidator(
  db: Db,
  kafka: KafkaJS.Kafka,
  cache: Cache,
): Promise<KafkaJS.Consumer> {
  const apply = invalidateFor(cache);
  return consumeLog(kafka, { groupId: INVALIDATOR }, async (message) => {
    await readEvent(db, INVALIDATOR, message, apply);
  });
}
