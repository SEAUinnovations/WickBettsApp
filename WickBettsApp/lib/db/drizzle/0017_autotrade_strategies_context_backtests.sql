-- 0017: Auto-trader v2 — confluence strategy params, per-symbol risk,
-- market-context snapshots and stored backtests (docs/adr/0012-admin-autotrade.md).
ALTER TABLE "autotrade_strategies" ADD COLUMN IF NOT EXISTS "params" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "autotrade_strategies" ADD COLUMN IF NOT EXISTS "use_market_context" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "autotrade_strategies" ADD COLUMN IF NOT EXISTS "risk_per_trade_pct" real;--> statement-breakpoint
ALTER TABLE "autotrade_strategies" ADD COLUMN IF NOT EXISTS "commission_per_lot" real DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "autotrade_context_snapshots" (
	"id" text PRIMARY KEY NOT NULL,
	"data" jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "autotrade_context_snapshots_created_idx" ON "autotrade_context_snapshots" ("created_at");--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "autotrade_backtests" (
	"id" text PRIMARY KEY NOT NULL,
	"strategy_id" text NOT NULL REFERENCES "autotrade_strategies"("id") ON DELETE cascade,
	"config" jsonb NOT NULL,
	"result" jsonb NOT NULL,
	"pass" boolean NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "autotrade_backtests_strategy_created_idx" ON "autotrade_backtests" ("strategy_id", "created_at");
