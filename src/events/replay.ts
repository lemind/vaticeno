// `events:replay` (contracts/http-and-cli.md): one broker's delivered events in a time window become pending again,
// and the publisher sends them anew. `not_applicable` rows stay: the queue carries tasks, not the history.
import { sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import type { Broker } from './publisher.js';

export async function replayDeliveries(
  db: Db,
  broker: Broker,
  window: { from?: Date; to?: Date } = {},
): Promise<number> {
  const from = window.from ?? new Date(0);
  const to = window.to ?? new Date('9999-12-31T00:00:00Z');
  const rows = await db.execute<{ event_id: string }>(sql`
    with replayed as (
      delete from event_deliveries
      where broker = ${broker} and status = 'delivered'
        and delivered_at >= ${from.toISOString()} and delivered_at < ${to.toISOString()}
      returning event_id
    )
    insert into event_pending (event_id, broker, pos)
    select r.event_id, ${broker}, e.pos from replayed r join events e on e.id = r.event_id
    on conflict do nothing
    returning event_id`);
  return rows.length;
}

// `events:replay --never-sent`: every event this broker has neither delivered nor queued, queued in order — the
// history of a database that ran with no broker (the droplet) moved to where one runs.
export async function queueNeverSent(db: Db, broker: Broker): Promise<number> {
  const rows = await db.execute<{ event_id: string }>(sql`
    insert into event_pending (event_id, broker, pos)
    select e.id, ${broker}, e.pos from events e
    where not exists (select 1 from event_deliveries d where d.event_id = e.id and d.broker = ${broker})
    on conflict do nothing
    returning event_id`);
  return rows.length;
}
