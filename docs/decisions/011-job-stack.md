# 011 — The job-market stack, built for real

**Date**: 2026-12-02 · **Decided by**: the owner · **Status**: accepted, spec 008 to follow ·
**Relates to**: constitution VII (2.12.0), `docs/decisions/003-redis-and-rabbitmq.md`

## What triggered it

The owner is applying for senior Node.js backend roles. A typical listing (December 2026) requires:

- Node.js 18+ and TypeScript, with the event loop, streams and backpressure understood.
- NestJS or a similar DI framework: modules, providers, middleware, guards.
- WebSocket (Socket.IO) in depth: namespaces, rooms, presence, scaling behind a load balancer, reconnects.
- PostgreSQL: schema design, indexes, transactions; an ORM (Drizzle, Prisma or TypeORM).
- Queues (RabbitMQ): queues and consumers, retry, DLQ.
- Redis: cache, pub/sub, session state.
- JWT and OAuth, REST API design, validation (class-validator).
- Clean code, review, ESLint and Prettier.

Four months of pet projects (vaticeno, grounnel) were meant, among other things, to let the owner say "I built
this" for exactly such a list. Checked against it on 2026-12-02, they cover Node, TypeScript, PostgreSQL, Drizzle,
REST, Prettier and OAuth as a client. They do not cover NestJS, Socket.IO, RabbitMQ, Redis pub/sub or sessions,
JWT, class-validator, ESLint, or streams with backpressure. Grounnel has Redis (rate limits, reservations, run
state) and Inngest retries, not RabbitMQ.

The cause was our own rule. Constitution VII kept Redis and message brokers out "until justified by
measurement", and decision 003 set triggers (a second instance, webhook ingest, a second platform) that one
server polling X never reaches. A pet project never reaches such a trigger. The rule protected simplicity and,
as a side effect, blocked the stack forever. That was the wrong trade for a project with this second purpose.

## The decision

- Constitution 2.12.0: Redis, RabbitMQ and WebSocket need no measured trigger. Running the stack is a goal.
- Every item on the list is built in vaticeno, each doing a real job in the product, none as a demo beside it.
- Vaticeno, not grounnel: grounnel runs on Vercel serverless, which cannot hold Socket.IO connections or run a
  consumer around the clock. Vaticeno already runs long-lived processes on its own server, has Postgres and
  Drizzle, OAuth with X, and real events worth pushing: a claim recorded, locked, judged; a stake settled.

## What gets built, and the job each does

| Requirement | Real job in vaticeno |
|---|---|
| Event loop, streams, backpressure | the verdict history exported as a stream from a Postgres cursor through `pipeline()`, honouring `drain` for slow clients |
| NestJS: modules, providers, middleware, guards | a new service `live/` in NestJS: claims, wagers, auth modules |
| Socket.IO | namespace `/claims`, a room per claim, presence ("N watching") in Redis, two instances behind Caddy with the Redis adapter, reconnect replays missed events by last event id |
| PostgreSQL | an `events` outbox written in the same transaction as the state change, indexed for the publisher |
| RabbitMQ | the outbox publisher → a topic exchange; one queue per consumer (live page, own feed, verdict replies later); retry through a TTL queue, then a DLQ; every consumer idempotent by event id |
| Redis | a cache of fetched evidence pages (decision 003's job), Socket.IO pub/sub, the owner's login sessions |
| JWT, OAuth, REST, class-validator | sign in with X (OAuth 2 PKCE) → a short JWT plus a refresh session in Redis; REST endpoints with class-validator DTOs |
| ESLint, Prettier | ESLint joins Prettier, both in CI |

## Rules that still hold

From decision 003, unchanged: correctness stays in Postgres (one reply per mention, lock, verdict, caps,
leases); a broker delivers at least once, so every consumer is idempotent and anything that posts goes through
the existing reservation; the X poll stays behind any push. From the constitution: one reply per mention, no
post text stored, the claim pipeline and the X client stay in the one TypeScript process. The Nest service reads
and pushes; it never posts to X and never signs.

## Cost and open points

- The server has 458 MB RAM and one CPU; RabbitMQ, Redis and two Nest instances do not fit. A 2 GB droplet costs
  more each month; the owner decides. Until then, local `docker compose` only.
- Branch: a new pull request for spec 008, or PR #28.

## What would reverse it

Nothing about load. If a piece proves to be pure ceremony with no job, it is cut; the list itself stays.
