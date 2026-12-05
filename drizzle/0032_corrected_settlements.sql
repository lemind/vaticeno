-- Spec 011, ADR 015: a verdict corrected while its stakes are in the 72-hour hold is voided on chain by the referee.
-- Every new correction carries the contract's reason code (1 source value, 2 resolver defect, 3 evidence fails the
-- contract); a correction to VOID needs a person. Both are checked on INSERT by a trigger, never by a NOT VALID check,
-- which Postgres would also apply to every later UPDATE of an old row (the bot marks corrections as posted).
ALTER TABLE "corrections" ADD COLUMN "chain_reason" smallint;--> statement-breakpoint
ALTER TABLE "corrections" ADD CONSTRAINT "corrections_chain_reason_check"
  CHECK ("chain_reason" IS NULL OR "chain_reason" BETWEEN 1 AND 3);--> statement-breakpoint
CREATE FUNCTION corrections_insert_rules() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.chain_reason IS NULL THEN
    RAISE EXCEPTION 'a correction needs its chain reason code (1, 2 or 3)' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.to_outcome = 'void' AND NEW.decided_by <> 'human' THEN
    RAISE EXCEPTION 'a correction to VOID needs a person' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER corrections_insert_rules BEFORE INSERT ON "corrections"
  FOR EACH ROW EXECUTE FUNCTION corrections_insert_rules();
--> statement-breakpoint
-- The code a void carried to the chain never changes; an old row's missing code may be filled once.
CREATE FUNCTION corrections_chain_reason_frozen() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.chain_reason IS NOT NULL AND NEW.chain_reason IS DISTINCT FROM OLD.chain_reason THEN
    RAISE EXCEPTION 'the chain reason of correction % is set', OLD.id USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER corrections_chain_reason_frozen BEFORE UPDATE OF chain_reason ON "corrections"
  FOR EACH ROW EXECUTE FUNCTION corrections_chain_reason_frozen();
--> statement-breakpoint
-- 0031's view with three columns appended. OR REPLACE keeps the grants; the WITH keeps security_invoker, which
-- OR REPLACE would otherwise reset.
CREATE OR REPLACE VIEW "published_verdicts" WITH (security_invoker = true) AS
SELECT
  r."claim_id",
  r."id" AS "resolution_id",
  coalesce(c."to_outcome", r."outcome") AS "outcome",
  r."outcome" AS "decided_outcome",
  c."id" IS NOT NULL AS "corrected",
  r."decided_by",
  r."decided_at",
  CASE WHEN coalesce(c."to_outcome", r."outcome") = 'void' AND c."id" IS NULL THEN r."void_reason" END AS "void_reason",
  CASE WHEN c."id" IS NULL THEN r."deciding_evidence_id" ELSE c."deciding_evidence_id" END AS "deciding_evidence_id",
  c."id" AS "correction_id",
  c."chain_reason",
  c."decided_by" AS "corrected_by"
FROM "resolutions" r
LEFT JOIN "corrections" c ON c."claim_id" = r."claim_id"
WHERE r."review_status" = 'final';
--> statement-breakpoint
-- One void per stake per contract (a market's contract can be replaced, and stake ids restart): recorded before it is
-- sent, every transaction appended as soon as it is broadcast, so a void is never sent twice or lost (FR-1108).
CREATE TABLE "stake_voids" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "network" text NOT NULL,
  "escrow" text NOT NULL,
  "stake_id" text NOT NULL,
  "claim_id" uuid NOT NULL REFERENCES "claims"("id"),
  "correction_id" uuid NOT NULL REFERENCES "corrections"("id"),
  "chain_reason" smallint NOT NULL,
  "state" text DEFAULT 'sending' NOT NULL,
  "tx_references" text[] DEFAULT '{}' NOT NULL,
  "attempts" integer DEFAULT 0 NOT NULL,
  "last_error" text,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  "finished_at" timestamptz,
  CONSTRAINT "stake_voids_state_check" CHECK ("state" IN ('sending', 'sent', 'late')),
  CONSTRAINT "stake_voids_chain_reason_check" CHECK ("chain_reason" BETWEEN 1 AND 3),
  CONSTRAINT "stake_voids_stake_unique" UNIQUE ("network", "escrow", "stake_id")
);
--> statement-breakpoint
-- Each per-stake alert reaches the owner once (FR-1109).
CREATE TABLE "stake_alerts" (
  "network" text NOT NULL,
  "escrow" text NOT NULL,
  "stake_id" text NOT NULL,
  "kind" text NOT NULL,
  "created_at" timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT "stake_alerts_pkey" PRIMARY KEY ("network", "escrow", "stake_id", "kind"),
  CONSTRAINT "stake_alerts_kind_check" CHECK ("kind" IN
    ('void_sent', 'void_failed', 'void_late', 'correction_needs_code', 'paid_superseded'))
);
--> statement-breakpoint
ALTER TABLE "stake_voids" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "stake_alerts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
GRANT SELECT, INSERT, UPDATE ON "stake_voids", "stake_alerts" TO settle_rw;--> statement-breakpoint
GRANT SELECT ON "stake_voids", "stake_alerts" TO status_ro;--> statement-breakpoint
CREATE POLICY "stake_voids_settle_rw_select" ON "stake_voids" FOR SELECT TO settle_rw USING (true);--> statement-breakpoint
CREATE POLICY "stake_voids_settle_rw_insert" ON "stake_voids" FOR INSERT TO settle_rw WITH CHECK (true);--> statement-breakpoint
CREATE POLICY "stake_voids_settle_rw_update" ON "stake_voids" FOR UPDATE TO settle_rw USING (true) WITH CHECK (true);--> statement-breakpoint
CREATE POLICY "stake_voids_status_ro_select" ON "stake_voids" FOR SELECT TO status_ro USING (true);--> statement-breakpoint
CREATE POLICY "stake_alerts_settle_rw_select" ON "stake_alerts" FOR SELECT TO settle_rw USING (true);--> statement-breakpoint
CREATE POLICY "stake_alerts_settle_rw_insert" ON "stake_alerts" FOR INSERT TO settle_rw WITH CHECK (true);--> statement-breakpoint
CREATE POLICY "stake_alerts_status_ro_select" ON "stake_alerts" FOR SELECT TO status_ro USING (true);
-- Down: DROP TABLE "stake_alerts";
-- DROP TABLE "stake_voids";
-- DROP VIEW "published_verdicts";
-- then re-run 0031's CREATE VIEW "published_verdicts" WITH (security_invoker = true) … and its GRANT SELECT … TO status_ro, settle_rw;
-- DROP TRIGGER corrections_chain_reason_frozen ON "corrections"; DROP FUNCTION corrections_chain_reason_frozen();
-- DROP TRIGGER corrections_insert_rules ON "corrections"; DROP FUNCTION corrections_insert_rules();
-- ALTER TABLE "corrections" DROP CONSTRAINT "corrections_chain_reason_check";
-- ALTER TABLE "corrections" DROP COLUMN "chain_reason";
