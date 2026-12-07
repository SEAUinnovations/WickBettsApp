-- 0028: weekly profit goal per auto-trading account, and the bot's requests
-- for permission to trade with more risk when it is behind.
CREATE TABLE IF NOT EXISTS "autotrade_goals" (
	"id" text PRIMARY KEY NOT NULL,
	"account_id" text NOT NULL REFERENCES "autotrade_accounts"("id") ON DELETE CASCADE,
	"week_start" text NOT NULL,
	"target_usd" real NOT NULL,
	"start_equity" real,
	"risk_multiplier" real DEFAULT 1 NOT NULL,
	"request_status" text,
	"request" jsonb,
	"requested_at" timestamp,
	"decided_at" timestamp,
	"assessment" jsonb,
	"met_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "autotrade_goals_account_week" ON "autotrade_goals" ("account_id", "week_start");
