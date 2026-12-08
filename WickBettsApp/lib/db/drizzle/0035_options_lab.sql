-- 0035: options lab (Alpaca paper): 0DTE strategy lanes and their paper trades.
CREATE TABLE IF NOT EXISTS "option_lanes" (
	"id" text PRIMARY KEY NOT NULL,
	"underlying" text NOT NULL,
	"params" jsonb NOT NULL,
	"stage" text DEFAULT 'study' NOT NULL,
	"generation" integer DEFAULT 0 NOT NULL,
	"parent_id" text,
	"backtest" jsonb,
	"paper" jsonb,
	"score" real,
	"note" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "option_paper_trades" (
	"id" text PRIMARY KEY NOT NULL,
	"lane_id" text NOT NULL,
	"day" text NOT NULL,
	"underlying" text NOT NULL,
	"contract" text NOT NULL,
	"side" text NOT NULL,
	"qty" integer DEFAULT 1 NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"entry_order_id" text,
	"exit_order_id" text,
	"entry_price" real,
	"exit_price" real,
	"exit_reason" text,
	"pnl_usd" real,
	"best_price" real,
	"trail_stop" real,
	"features" jsonb,
	"opened_at" timestamp DEFAULT now() NOT NULL,
	"closed_at" timestamp
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "option_paper_trades_lane_idx" ON "option_paper_trades" ("lane_id", "day");
