-- 0032: risk profiles (low / moderate / high) and goal time windows.
ALTER TABLE "autotrade_accounts" ADD COLUMN IF NOT EXISTS "risk_profile" text DEFAULT 'moderate' NOT NULL;
--> statement-breakpoint
ALTER TABLE "autotrade_accounts" ALTER COLUMN "max_open_positions" SET DEFAULT 6;
--> statement-breakpoint
-- Demo accounts start on Moderate: 1% a trade, −4% daily stop, 6 open positions
-- (one per symbol). Live accounts keep their own numbers until you pick a profile.
UPDATE "autotrade_accounts" SET "risk_per_trade_pct" = 1, "risk_per_trade_amount" = NULL, "max_daily_loss_pct" = 4, "max_open_positions" = 6 WHERE "environment" = 'demo';
--> statement-breakpoint
ALTER TABLE "autotrade_goals" ADD COLUMN IF NOT EXISTS "window" text DEFAULT 'week' NOT NULL;
--> statement-breakpoint
ALTER TABLE "autotrade_goals" ADD COLUMN IF NOT EXISTS "ends_at" timestamp;
--> statement-breakpoint
ALTER TABLE "autotrade_goals" ADD COLUMN IF NOT EXISTS "auto_max_multiplier" real DEFAULT 1 NOT NULL;
