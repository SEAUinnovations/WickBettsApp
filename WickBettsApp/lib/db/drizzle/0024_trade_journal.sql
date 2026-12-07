-- 0024: closed GenesisFX trades for the trade journal. pump.fun trades are
-- read straight from crypto_positions.
CREATE TABLE IF NOT EXISTS "autotrade_trades" (
	"id" text PRIMARY KEY NOT NULL,
	"account_id" text NOT NULL REFERENCES "autotrade_accounts"("id") ON DELETE CASCADE,
	"strategy_id" text,
	"position_id" text NOT NULL,
	"symbol" text,
	"side" text NOT NULL,
	"lots" real,
	"entry_price" real NOT NULL,
	"stop_loss" real,
	"take_profit" real,
	"exit_price" real,
	"risk" real,
	"pnl" real,
	"currency" text,
	"exit_reason" text,
	"estimated" boolean DEFAULT true NOT NULL,
	"why" text,
	"meta" jsonb,
	"opened_at" timestamp NOT NULL,
	"closed_at" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "autotrade_trades_account_position" ON "autotrade_trades" ("account_id", "position_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "autotrade_trades_closed_at" ON "autotrade_trades" ("closed_at");
