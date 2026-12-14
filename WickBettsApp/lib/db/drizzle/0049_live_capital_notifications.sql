-- 0049: a LIVE account's own bot balance (separate from demo / paper capital)
-- a per-account notifications switch, cash / trade credit / margin, and the
-- demo account a live account copies its strategy lanes from.
ALTER TABLE "autotrade_accounts" ADD COLUMN IF NOT EXISTS "live_capital_usd" real;
--> statement-breakpoint
ALTER TABLE "autotrade_accounts" ADD COLUMN IF NOT EXISTS "live_capital_set_at" timestamp;
--> statement-breakpoint
ALTER TABLE "autotrade_accounts" ADD COLUMN IF NOT EXISTS "notifications_enabled" boolean DEFAULT true NOT NULL;
--> statement-breakpoint
ALTER TABLE "autotrade_accounts" ADD COLUMN IF NOT EXISTS "trade_credit_usd" real;
--> statement-breakpoint
ALTER TABLE "autotrade_accounts" ADD COLUMN IF NOT EXISTS "leverage" integer DEFAULT 500 NOT NULL;
--> statement-breakpoint
ALTER TABLE "autotrade_accounts" ADD COLUMN IF NOT EXISTS "last_cash_balance" real;
--> statement-breakpoint
ALTER TABLE "autotrade_accounts" ADD COLUMN IF NOT EXISTS "last_credit" real;
--> statement-breakpoint
ALTER TABLE "autotrade_accounts" ADD COLUMN IF NOT EXISTS "last_margin_available" real;
--> statement-breakpoint
ALTER TABLE "autotrade_accounts" ADD COLUMN IF NOT EXISTS "lane_source_account_id" text;
--> statement-breakpoint
ALTER TABLE "autotrade_accounts" ADD COLUMN IF NOT EXISTS "lanes_synced_at" timestamp;
