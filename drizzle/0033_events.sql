-- Spec 012 (decision 011): every fact once in Postgres, then to the log and the queue by one publisher. Expand-only
-- (research R10): new columns with defaults and new tables; nothing existing changes meaning. data-model.md.
ALTER TABLE "claims" ADD COLUMN "event_seq" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "claims" ADD COLUMN "row_version" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
-- The claim page's cache key (contracts/http-and-cli.md): raised on every write of the row, whoever writes it.
CREATE FUNCTION claims_row_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.row_version := OLD.row_version + 1;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER claims_row_version BEFORE UPDATE ON "claims"
  FOR EACH ROW EXECUTE FUNCTION claims_row_version();
--> statement-breakpoint
CREATE TABLE "events" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "pos" bigint GENERATED ALWAYS AS IDENTITY NOT NULL,
  "claim_id" uuid NOT NULL REFERENCES "claims"("id"),
  "seq" integer NOT NULL,
  "type" text NOT NULL,
  "origin" text NOT NULL,
  "schema_version" smallint DEFAULT 1 NOT NULL,
  "facts" jsonb NOT NULL,
  "occurred_at" timestamptz,
  "observed_at" timestamptz DEFAULT now() NOT NULL,
  "network" text,
  "contract" text,
  "stake_id" numeric(78, 0),
  "observed_block_number" bigint,
  "observed_block_hash" text,
  CONSTRAINT "events_pos_unique" UNIQUE ("pos"),
  CONSTRAINT "events_claim_seq_unique" UNIQUE ("claim_id", "seq"),
  CONSTRAINT "events_seq_check" CHECK ("seq" >= 1),
  CONSTRAINT "events_type_check" CHECK ("type" IN ('claim.recorded', 'claim.locked', 'claim.judged', 'claim.corrected',
    'stake.matched', 'stake.settled', 'stake.paid', 'stake.voided', 'stake.refunded', 'stake.expired')),
  CONSTRAINT "events_origin_check" CHECK (
    ("origin" = 'db' AND "type" LIKE 'claim.%' AND "network" IS NULL AND "contract" IS NULL AND "stake_id" IS NULL
      AND "observed_block_number" IS NULL AND "observed_block_hash" IS NULL)
    OR ("origin" = 'chain' AND "type" LIKE 'stake.%' AND "network" IS NOT NULL AND "contract" IS NOT NULL
      AND "contract" = lower("contract") AND "stake_id" IS NOT NULL AND "observed_block_number" IS NOT NULL
      AND "observed_block_hash" IS NOT NULL))
);
--> statement-breakpoint
-- A chain state observed twice is written once.
CREATE UNIQUE INDEX "events_chain_state_unique" ON "events" ("network", "contract", "stake_id", "type")
  WHERE "origin" = 'chain';
--> statement-breakpoint
CREATE TABLE "event_deliveries" (
  "event_id" uuid NOT NULL REFERENCES "events"("id"),
  "broker" text NOT NULL,
  "status" text NOT NULL,
  "delivered_at" timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT "event_deliveries_pkey" PRIMARY KEY ("event_id", "broker"),
  CONSTRAINT "event_deliveries_broker_check" CHECK ("broker" IN ('kafka', 'rabbitmq')),
  CONSTRAINT "event_deliveries_status_check" CHECK ("status" IN ('delivered', 'not_applicable'))
);
--> statement-breakpoint
-- What each broker has not been sent: the publisher reads this table alone, oldest first.
CREATE TABLE "event_pending" (
  "event_id" uuid NOT NULL REFERENCES "events"("id"),
  "broker" text NOT NULL,
  "pos" bigint NOT NULL,
  CONSTRAINT "event_pending_pkey" PRIMARY KEY ("broker", "pos"),
  CONSTRAINT "event_pending_event_broker_unique" UNIQUE ("event_id", "broker"),
  CONSTRAINT "event_pending_broker_check" CHECK ("broker" IN ('kafka', 'rabbitmq'))
);
--> statement-breakpoint
CREATE TABLE "processed_events" (
  "reader" text NOT NULL,
  "event_id" uuid NOT NULL,
  "claim_id" uuid NOT NULL,
  "seq" integer NOT NULL,
  "outcome" text DEFAULT 'applied' NOT NULL,
  "processed_at" timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT "processed_events_pkey" PRIMARY KEY ("reader", "event_id"),
  CONSTRAINT "processed_events_outcome_check" CHECK ("outcome" IN ('applied', 'rejected'))
);
--> statement-breakpoint
CREATE INDEX "processed_events_claim_seq_idx" ON "processed_events" ("reader", "claim_id", "seq" DESC);
--> statement-breakpoint
-- The queue's attempt count and dead letter (RabbitMQ 4 does not count republished copies, research R12).
CREATE TABLE "task_attempts" (
  "task_id" uuid PRIMARY KEY NOT NULL,
  "queue" text NOT NULL,
  "attempts" smallint DEFAULT 0 NOT NULL,
  "last_error" text,
  "dead_at" timestamptz,
  CONSTRAINT "task_attempts_queue_check" CHECK ("queue" IN ('feed.post')),
  CONSTRAINT "task_attempts_attempts_check" CHECK ("attempts" >= 0)
);
--> statement-breakpoint
CREATE TABLE "stats_v1_author" (
  "author_x_user_id" text PRIMARY KEY NOT NULL,
  "hits" integer DEFAULT 0 NOT NULL,
  "misses" integer DEFAULT 0 NOT NULL,
  "voids" integer DEFAULT 0 NOT NULL,
  "corrected" integer DEFAULT 0 NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "stats_v1_daily" (
  "day" date PRIMARY KEY NOT NULL,
  "recorded" integer DEFAULT 0 NOT NULL,
  "judged" integer DEFAULT 0 NOT NULL,
  "corrected" integer DEFAULT 0 NOT NULL,
  "stakes_matched" integer DEFAULT 0 NOT NULL,
  "stakes_settled" integer DEFAULT 0 NOT NULL,
  "stakes_paid" integer DEFAULT 0 NOT NULL,
  "stakes_voided" integer DEFAULT 0 NOT NULL,
  "stakes_refunded" integer DEFAULT 0 NOT NULL,
  "stakes_expired" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
-- The settlement worker's watch list: bounded, fair batches, least recently read first (FR-1203).
CREATE TABLE "stake_watch" (
  "network" text NOT NULL,
  "contract" text NOT NULL,
  "stake_id" numeric(78, 0) NOT NULL,
  "claim_id" uuid NOT NULL REFERENCES "claims"("id"),
  "last_read_at" timestamptz,
  "done_at" timestamptz,
  CONSTRAINT "stake_watch_pkey" PRIMARY KEY ("network", "contract", "stake_id"),
  CONSTRAINT "stake_watch_contract_check" CHECK ("contract" = lower("contract"))
);
--> statement-breakpoint
CREATE INDEX "stake_watch_due_idx" ON "stake_watch" ("last_read_at" NULLS FIRST) WHERE "done_at" IS NULL;
--> statement-breakpoint
-- Set once a claim's stake list was read at a finalized block past its deadline: no stake can be added after it.
ALTER TABLE "settlement_outbox" ADD COLUMN "stakes_listed_at" timestamptz;--> statement-breakpoint
GRANT UPDATE ("stakes_listed_at") ON "settlement_outbox" TO settle_rw;--> statement-breakpoint
ALTER TABLE "events" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "event_deliveries" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "event_pending" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "processed_events" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "task_attempts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "stats_v1_author" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "stats_v1_daily" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "stake_watch" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
-- The settlement worker: its chain events, their pending rows, the claim's sequence, its watch list. The trigger
-- raises row_version on the same update, which needs no grant of its own.
GRANT SELECT, INSERT ON "events" TO settle_rw;--> statement-breakpoint
GRANT INSERT ON "event_pending" TO settle_rw;--> statement-breakpoint
GRANT UPDATE ("event_seq") ON "claims" TO settle_rw;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "stake_watch" TO settle_rw;--> statement-breakpoint
CREATE POLICY "events_settle_rw_select" ON "events" FOR SELECT TO settle_rw USING (true);--> statement-breakpoint
CREATE POLICY "events_settle_rw_insert" ON "events" FOR INSERT TO settle_rw WITH CHECK ("origin" = 'chain');--> statement-breakpoint
CREATE POLICY "event_pending_settle_rw_insert" ON "event_pending" FOR INSERT TO settle_rw WITH CHECK (true);--> statement-breakpoint
CREATE POLICY "claims_settle_rw_update" ON "claims" FOR UPDATE TO settle_rw USING (true) WITH CHECK (true);--> statement-breakpoint
CREATE POLICY "stake_watch_settle_rw_select" ON "stake_watch" FOR SELECT TO settle_rw USING (true);--> statement-breakpoint
CREATE POLICY "stake_watch_settle_rw_insert" ON "stake_watch" FOR INSERT TO settle_rw WITH CHECK (true);--> statement-breakpoint
CREATE POLICY "stake_watch_settle_rw_update" ON "stake_watch" FOR UPDATE TO settle_rw USING (true) WITH CHECK (true);--> statement-breakpoint
-- The status page.
GRANT SELECT ON "events", "task_attempts", "stats_v1_author", "stats_v1_daily" TO status_ro;--> statement-breakpoint
CREATE POLICY "events_status_ro_select" ON "events" FOR SELECT TO status_ro USING (true);--> statement-breakpoint
CREATE POLICY "task_attempts_status_ro_select" ON "task_attempts" FOR SELECT TO status_ro USING (true);--> statement-breakpoint
CREATE POLICY "stats_v1_author_status_ro_select" ON "stats_v1_author" FOR SELECT TO status_ro USING (true);--> statement-breakpoint
CREATE POLICY "stats_v1_daily_status_ro_select" ON "stats_v1_daily" FOR SELECT TO status_ro USING (true);--> statement-breakpoint
-- The statistics reader and its rebuild. Created without a login so the migration applies on a fresh local
-- database; the password is set by hand, like status_ro and settle_rw.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stats_rw') THEN
    CREATE ROLE stats_rw NOLOGIN;
  END IF;
END $$;
--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO stats_rw;--> statement-breakpoint
-- published_verdicts is security_invoker: reading it needs its two tables too.
GRANT SELECT ON "events", "claims", "published_verdicts", "resolutions", "corrections" TO stats_rw;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "processed_events", "stats_v1_author", "stats_v1_daily" TO stats_rw;--> statement-breakpoint
CREATE POLICY "events_stats_rw_select" ON "events" FOR SELECT TO stats_rw USING (true);--> statement-breakpoint
CREATE POLICY "claims_stats_rw_select" ON "claims" FOR SELECT TO stats_rw USING (true);--> statement-breakpoint
CREATE POLICY "resolutions_stats_rw_select" ON "resolutions" FOR SELECT TO stats_rw USING (true);--> statement-breakpoint
CREATE POLICY "corrections_stats_rw_select" ON "corrections" FOR SELECT TO stats_rw USING (true);--> statement-breakpoint
CREATE POLICY "processed_events_stats_rw_select" ON "processed_events" FOR SELECT TO stats_rw
  USING ("reader" LIKE 'statistics:%');--> statement-breakpoint
CREATE POLICY "processed_events_stats_rw_insert" ON "processed_events" FOR INSERT TO stats_rw
  WITH CHECK ("reader" LIKE 'statistics:%');--> statement-breakpoint
CREATE POLICY "processed_events_stats_rw_update" ON "processed_events" FOR UPDATE TO stats_rw
  USING ("reader" LIKE 'statistics:%') WITH CHECK ("reader" LIKE 'statistics:%');--> statement-breakpoint
CREATE POLICY "stats_v1_author_stats_rw_all" ON "stats_v1_author" FOR ALL TO stats_rw USING (true) WITH CHECK (true);--> statement-breakpoint
CREATE POLICY "stats_v1_daily_stats_rw_all" ON "stats_v1_daily" FOR ALL TO stats_rw USING (true) WITH CHECK (true);
-- Down: DROP POLICY on stats_v1_daily, stats_v1_author, processed_events (three), corrections, resolutions, claims and
-- events for stats_rw; REVOKE ALL ON every table above FROM stats_rw; REVOKE USAGE ON SCHEMA public FROM stats_rw;
-- DROP ROLE stats_rw;
-- REVOKE UPDATE ("stakes_listed_at") ON "settlement_outbox" FROM settle_rw;
-- ALTER TABLE "settlement_outbox" DROP COLUMN "stakes_listed_at";
-- DROP POLICY claims_settle_rw_update ON "claims"; REVOKE UPDATE ("event_seq") ON "claims" FROM settle_rw;
-- DROP TABLE "stake_watch", "stats_v1_daily", "stats_v1_author", "task_attempts", "processed_events",
--   "event_pending", "event_deliveries", "events";
-- DROP TRIGGER claims_row_version ON "claims"; DROP FUNCTION claims_row_version();
-- ALTER TABLE "claims" DROP COLUMN "row_version"; ALTER TABLE "claims" DROP COLUMN "event_seq";
