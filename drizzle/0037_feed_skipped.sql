-- An event post given up for want of bookmaker odds is kept as `skipped`, so the same event is never searched and
-- priced again (spec 005 FR-021a). Like a failed or dry-run row it holds no slot.
ALTER TABLE "feed_posts" DROP CONSTRAINT "feed_posts_status_check";--> statement-breakpoint
ALTER TABLE "feed_posts" DROP CONSTRAINT "feed_posts_slot_check";--> statement-breakpoint
ALTER TABLE "feed_posts" ADD CONSTRAINT "feed_posts_status_check" CHECK ("feed_posts"."status" in ('reserved', 'posted', 'failed', 'dry_run', 'skipped'));--> statement-breakpoint
ALTER TABLE "feed_posts" ADD CONSTRAINT "feed_posts_slot_check" CHECK (("feed_posts"."status" in ('failed', 'dry_run', 'skipped')) = ("feed_posts"."slot" is null) and ("feed_posts"."slot" is null or "feed_posts"."slot" >= 1));
-- Down: DELETE FROM "feed_posts" WHERE "status" = 'skipped'; then re-add 0011's two CHECKs without 'skipped'.
