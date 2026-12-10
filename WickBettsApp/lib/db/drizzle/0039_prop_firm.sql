-- 0039: prop firm bot (services/autotrade/propfirm). A Tradovate account can be
-- marked as a prop firm account (Lucid: plan, phase, size, checkout options);
-- the bot then trades it under that firm's rules. prop_state holds the rule
-- bookkeeping (EOD peak, day P&L history, payouts); prop_settings the owner's
-- bot settings (hold time, stop mode, entries per day).
ALTER TABLE "autotrade_accounts" ADD COLUMN IF NOT EXISTS "prop_firm" text;
--> statement-breakpoint
ALTER TABLE "autotrade_accounts" ADD COLUMN IF NOT EXISTS "prop_plan" text;
--> statement-breakpoint
ALTER TABLE "autotrade_accounts" ADD COLUMN IF NOT EXISTS "prop_phase" text;
--> statement-breakpoint
ALTER TABLE "autotrade_accounts" ADD COLUMN IF NOT EXISTS "prop_size" integer;
--> statement-breakpoint
ALTER TABLE "autotrade_accounts" ADD COLUMN IF NOT EXISTS "prop_options" jsonb DEFAULT '{}'::jsonb NOT NULL;
--> statement-breakpoint
ALTER TABLE "autotrade_accounts" ADD COLUMN IF NOT EXISTS "prop_settings" jsonb DEFAULT '{}'::jsonb NOT NULL;
--> statement-breakpoint
ALTER TABLE "autotrade_accounts" ADD COLUMN IF NOT EXISTS "prop_state" jsonb;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "prop_lanes" (
	"id" text PRIMARY KEY NOT NULL,
	"playbook" text NOT NULL,
	"symbol" text NOT NULL,
	"rr" real NOT NULL,
	"stage" text DEFAULT 'learning' NOT NULL,
	"stage_reason" text,
	"stats" jsonb,
	"rs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"trades_per_day" real DEFAULT 0 NOT NULL,
	"history_days" integer DEFAULT 0 NOT NULL,
	"graded_at" timestamp,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
