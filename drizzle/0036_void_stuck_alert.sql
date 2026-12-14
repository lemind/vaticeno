-- Settlement review (spec 012 T1256p): a void still unconfirmed as its hold nears its end is alerted once per stake.
ALTER TABLE "stake_alerts" DROP CONSTRAINT "stake_alerts_kind_check";
--> statement-breakpoint
ALTER TABLE "stake_alerts" ADD CONSTRAINT "stake_alerts_kind_check" CHECK ("kind" IN
  ('void_sent', 'void_failed', 'void_late', 'void_stuck', 'correction_needs_code', 'paid_superseded'));
-- Down: DELETE FROM "stake_alerts" WHERE "kind" = 'void_stuck'; then re-add 0032's CHECK without 'void_stuck'.
