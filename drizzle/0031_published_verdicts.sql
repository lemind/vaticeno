-- Spec 010, ADRs 013 and 014. The published verdict, stated once: the final resolution, replaced by its correction
-- when there is one. Pages, the record, the status page and settlement (Node and Python) all read it.
-- security_invoker: each role still sees only what its own row-level policies allow.
CREATE VIEW "published_verdicts" WITH (security_invoker = true) AS
SELECT
  r."claim_id",
  r."id" AS "resolution_id",
  coalesce(c."to_outcome", r."outcome") AS "outcome",
  r."outcome" AS "decided_outcome",
  c."id" IS NOT NULL AS "corrected",
  r."decided_by",
  r."decided_at",
  CASE WHEN coalesce(c."to_outcome", r."outcome") = 'void' AND c."id" IS NULL THEN r."void_reason" END AS "void_reason",
  CASE WHEN c."id" IS NULL THEN r."deciding_evidence_id" ELSE c."deciding_evidence_id" END AS "deciding_evidence_id"
FROM "resolutions" r
LEFT JOIN "corrections" c ON c."claim_id" = r."claim_id"
WHERE r."review_status" = 'final';
--> statement-breakpoint
GRANT SELECT ON "published_verdicts" TO status_ro, settle_rw;--> statement-breakpoint
GRANT SELECT ON "corrections" TO status_ro, settle_rw;--> statement-breakpoint
CREATE POLICY "corrections_status_ro_select" ON "corrections" FOR SELECT TO status_ro USING (true);--> statement-breakpoint
CREATE POLICY "corrections_settle_rw_select" ON "corrections" FOR SELECT TO settle_rw USING (true);--> statement-breakpoint
-- A VOID is never published unread (008 FR-801). NOT VALID: VOIDs published before 2026-12-03 stay as they were;
-- every insert and update from now on is checked. The resolver and the verdict job refuse it earlier.
ALTER TABLE "resolutions" ADD CONSTRAINT "resolutions_void_needs_human_check"
  CHECK ("review_status" <> 'final' OR "outcome" IS DISTINCT FROM 'void' OR "decided_by" = 'human') NOT VALID;--> statement-breakpoint
-- A verdict deliberately not posted (its author sent STOP), so the owed-work audit can tell it from one that may
-- have landed (ADR 014).
ALTER TABLE "claims" ADD COLUMN "verdict_withheld" text;--> statement-breakpoint
ALTER TABLE "claims" ADD CONSTRAINT "claims_verdict_withheld_check" CHECK ("verdict_withheld" IN ('stopped'));
-- Down: ALTER TABLE "claims" DROP CONSTRAINT "claims_verdict_withheld_check";
-- ALTER TABLE "claims" DROP COLUMN "verdict_withheld";
-- ALTER TABLE "resolutions" DROP CONSTRAINT "resolutions_void_needs_human_check";
-- DROP POLICY "corrections_settle_rw_select" ON "corrections";
-- DROP POLICY "corrections_status_ro_select" ON "corrections";
-- REVOKE SELECT ON "corrections" FROM status_ro, settle_rw;
-- DROP VIEW "published_verdicts";
