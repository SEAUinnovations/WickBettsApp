-- 0020: admin crypto bot (pump.fun via PumpPortal) — docs/adr/0013-crypto-bot.md.
CREATE TABLE IF NOT EXISTS "crypto_bot_settings" (
	"id" text PRIMARY KEY NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"mode" text DEFAULT 'paper' NOT NULL,
	"new_launches" boolean DEFAULT true NOT NULL,
	"trending" boolean DEFAULT true NOT NULL,
	"trade_size_sol" real DEFAULT 0.25 NOT NULL,
	"max_open_positions" integer DEFAULT 3 NOT NULL,
	"max_trades_per_day" integer DEFAULT 20 NOT NULL,
	"max_daily_loss_sol" real DEFAULT 2 NOT NULL,
	"slippage_pct" real DEFAULT 15 NOT NULL,
	"priority_fee_sol" real DEFAULT 0.0005 NOT NULL,
	"paper_start_sol" real DEFAULT 10 NOT NULL,
	"wallet_public_key" text,
	"wallet_secret_ciphertext" text,
	"halted_reason" text,
	"last_error" text,
	"last_tick_at" timestamp,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "crypto_positions" (
	"id" text PRIMARY KEY NOT NULL,
	"mode" text NOT NULL,
	"strategy" text NOT NULL,
	"mint" text NOT NULL,
	"symbol" text NOT NULL,
	"name" text NOT NULL,
	"venue" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"entry_sol" real NOT NULL,
	"tokens_bought" real NOT NULL,
	"tokens" real NOT NULL,
	"entry_price_sol" real NOT NULL,
	"last_price_sol" real NOT NULL,
	"high_price_sol" real NOT NULL,
	"sol_out" real DEFAULT 0 NOT NULL,
	"tp1_done" boolean DEFAULT false NOT NULL,
	"sol_usd_at_entry" real,
	"exit_reason" text,
	"buy_signature" text,
	"sell_signatures" jsonb,
	"meta" jsonb,
	"opened_at" timestamp DEFAULT now() NOT NULL,
	"closed_at" timestamp,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "crypto_positions_status_idx" ON "crypto_positions" ("status");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "crypto_positions_mint_idx" ON "crypto_positions" ("mint");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "crypto_events" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"mint" text,
	"symbol" text,
	"message" text NOT NULL,
	"payload" jsonb,
	"created_at" timestamp DEFAULT now() NOT NULL
);
