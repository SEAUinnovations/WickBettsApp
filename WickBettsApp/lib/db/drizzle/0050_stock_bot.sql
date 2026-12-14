-- 0050: stock bot on Robinhood Agentic Trading (paper = demo, live = real orders).
CREATE TABLE IF NOT EXISTS "stock_bot" (
  "id" text PRIMARY KEY NOT NULL,
  "settings" jsonb,
  "last_graded_at" timestamp,
  "last_run_at" timestamp,
  "last_run" jsonb,
  "last_error" text,
  "updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "stock_lanes" (
  "id" text PRIMARY KEY NOT NULL,
  "symbol" text NOT NULL,
  "playbook" text NOT NULL,
  "stage" text DEFAULT 'learning' NOT NULL,
  "stage_reason" text,
  "stats" jsonb,
  "enabled" boolean DEFAULT false NOT NULL,
  "graded_at" timestamp,
  "updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "stock_positions" (
  "id" text PRIMARY KEY NOT NULL,
  "mode" text NOT NULL,
  "symbol" text NOT NULL,
  "lane_id" text,
  "qty" real NOT NULL,
  "entry_price" real NOT NULL,
  "stop_price" real NOT NULL,
  "status" text DEFAULT 'open' NOT NULL,
  "exit_price" real,
  "exit_reason" text,
  "pnl" real,
  "broker_order_id" text,
  "opened_at" timestamp DEFAULT now() NOT NULL,
  "closed_at" timestamp
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "stock_positions_status_idx" ON "stock_positions" ("status","mode");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "stock_orders" (
  "id" text PRIMARY KEY NOT NULL,
  "action" text NOT NULL,
  "symbol" text NOT NULL,
  "qty" real NOT NULL,
  "limit_price" real,
  "stop_price" real,
  "lane_id" text,
  "position_id" text,
  "reason" text,
  "status" text DEFAULT 'pending' NOT NULL,
  "result" jsonb,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "decided_at" timestamp
);
