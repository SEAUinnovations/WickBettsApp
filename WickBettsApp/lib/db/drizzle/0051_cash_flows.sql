-- 0051: deposits / withdrawals per broker account, for the journal's statistics.
ALTER TABLE "autotrade_accounts" ADD COLUMN IF NOT EXISTS "deposits_usd" real;
--> statement-breakpoint
ALTER TABLE "autotrade_accounts" ADD COLUMN IF NOT EXISTS "withdrawals_usd" real;
--> statement-breakpoint
ALTER TABLE "autotrade_accounts" ADD COLUMN IF NOT EXISTS "cash_baseline_usd" real;
--> statement-breakpoint
ALTER TABLE "autotrade_accounts" ADD COLUMN IF NOT EXISTS "cash_baseline_at" timestamp;
--> statement-breakpoint
ALTER TABLE "autotrade_accounts" ADD COLUMN IF NOT EXISTS "pending_cash_flow" jsonb;
--> statement-breakpoint
ALTER TABLE "autotrade_accounts" ADD COLUMN IF NOT EXISTS "flows_at_baseline_usd" real;
