-- Spec 012 FR-1224/FR-1225: the bot's memory, today in `.state/ingest.json` and `.state/x-oauth.json`, as tables
-- that keep the files' fields one for one. Expand-only: new tables only. data-model.md, "The bot's memory".
CREATE TABLE "ingest_state" (
  "id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
  "mentions_since_id" text,
  "last_successful_poll_at" timestamptz,
  "failing_tweet_id" text,
  "failing_attempts" smallint,
  "failing_next_at" timestamptz,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT "ingest_state_one_row_check" CHECK ("id" = 1),
  CONSTRAINT "ingest_state_failing_check" CHECK (
    ("failing_tweet_id" IS NULL) = ("failing_attempts" IS NULL)
    AND ("failing_tweet_id" IS NOT NULL OR "failing_next_at" IS NULL)
    AND ("failing_attempts" IS NULL OR "failing_attempts" >= 1))
);
--> statement-breakpoint
CREATE TABLE "replied_mentions" (
  "tweet_id" text PRIMARY KEY NOT NULL,
  "pos" bigint GENERATED ALWAYS AS IDENTITY NOT NULL,
  "replied_at" timestamptz DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "replied_mentions_pos_idx" ON "replied_mentions" ("pos");--> statement-breakpoint
CREATE TABLE "reply_log" (
  "id" bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY NOT NULL,
  "author_x_user_id" text NOT NULL,
  "at" timestamptz NOT NULL
);
--> statement-breakpoint
CREATE TABLE "mention_stops" (
  "author_x_user_id" text PRIMARY KEY NOT NULL,
  "conversation_id" text NOT NULL,
  "stopped_at" timestamptz DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pending_quotes" (
  "tweet_id" text PRIMARY KEY NOT NULL,
  "pos" bigint GENERATED ALWAYS AS IDENTITY NOT NULL,
  "author_x_user_id" text NOT NULL,
  "attempts" smallint NOT NULL,
  "next_at" timestamptz NOT NULL,
  "quote_topic" text,
  "conversation_id" text,
  CONSTRAINT "pending_quotes_attempts_check" CHECK ("attempts" >= 0)
);
--> statement-breakpoint
CREATE TABLE "x_token" (
  "id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
  "ciphertext" bytea NOT NULL,
  "iv" bytea NOT NULL,
  "auth_tag" bytea NOT NULL,
  "key_id" smallint NOT NULL,
  "expires_at" timestamptz NOT NULL,
  "updated_at" timestamptz DEFAULT now() NOT NULL,
  CONSTRAINT "x_token_one_row_check" CHECK ("id" = 1),
  CONSTRAINT "x_token_iv_check" CHECK (octet_length("iv") = 12),
  CONSTRAINT "x_token_auth_tag_check" CHECK (octet_length("auth_tag") = 16)
);
--> statement-breakpoint
-- RLS on with no policies: only the Node processes' owner connection reads or writes the bot's memory.
ALTER TABLE "ingest_state" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "replied_mentions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "reply_log" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "mention_stops" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "pending_quotes" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "x_token" ENABLE ROW LEVEL SECURITY;
-- Down: DROP TABLE "x_token", "pending_quotes", "mention_stops", "reply_log", "replied_mentions", "ingest_state";
