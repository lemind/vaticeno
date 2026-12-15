-- Spec 012 T1256b: who decided the published outcome, and when — the correction's decider and time when there is one.
-- 0032's view with two columns appended; OR REPLACE keeps the grants, the WITH keeps security_invoker (ADR 013).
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
  c."decided_by" AS "corrected_by",
  coalesce(c."decided_by", r."decided_by") AS "final_decided_by",
  coalesce(c."created_at", r."decided_at") AS "final_decided_at"
FROM "resolutions" r
LEFT JOIN "corrections" c ON c."claim_id" = r."claim_id"
WHERE r."review_status" = 'final';
-- Down: DROP VIEW "published_verdicts"; then re-run 0032's CREATE VIEW "published_verdicts" WITH (security_invoker = true) …
-- and GRANT SELECT ON "published_verdicts" TO status_ro, settle_rw, stats_rw;
