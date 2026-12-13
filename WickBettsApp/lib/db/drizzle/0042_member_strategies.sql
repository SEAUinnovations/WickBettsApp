-- 0042: member bots (docs/adr/0017-member-strategy-selector.md). Members
-- build or adopt their own strategies (admin-greenlit lanes are editable
-- templates they copy, review and adopt), buy credits for the AI lane builder,
-- and paper trade with every order waiting for their own approval.
-- member_agreements and member_credit_ledger are insert-only.
CREATE TABLE IF NOT EXISTS "member_profiles" (
	"user_id" text PRIMARY KEY NOT NULL REFERENCES "users"("id") ON DELETE cascade,
	"markets" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"experience" text,
	"risk_level" text,
	"paper_balance" real DEFAULT 10000 NOT NULL,
	"paper_start_balance" real DEFAULT 10000 NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "member_agreements" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL REFERENCES "users"("id") ON DELETE cascade,
	"version" text NOT NULL,
	"text_hash" text NOT NULL,
	"typed_name" text NOT NULL,
	"ip" text,
	"user_agent" text,
	"accepted_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "member_agreements_user_idx" ON "member_agreements" ("user_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "member_lane_templates" (
	"id" text PRIMARY KEY NOT NULL,
	"source_strategy_id" text,
	"playbook" text NOT NULL,
	"graded_symbol" text NOT NULL,
	"title" text NOT NULL,
	"description" text NOT NULL,
	"rules" jsonb NOT NULL,
	"stats" jsonb,
	"published" boolean DEFAULT true NOT NULL,
	"published_by" text,
	"published_at" timestamp DEFAULT now() NOT NULL,
	"withdrawn_at" timestamp
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "member_strategies" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL REFERENCES "users"("id") ON DELETE cascade,
	"name" text NOT NULL,
	"origin" text DEFAULT 'custom' NOT NULL,
	"template_id" text,
	"rules" jsonb NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"confirmed_rules" jsonb,
	"adopted_at" timestamp,
	"last_backtest" jsonb,
	"source_text" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "member_strategies_user_idx" ON "member_strategies" ("user_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "member_placements" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL REFERENCES "users"("id") ON DELETE cascade,
	"strategy_id" text NOT NULL REFERENCES "member_strategies"("id") ON DELETE cascade,
	"symbol" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"last_signal_bar_time" real,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "member_placements_strategy_symbol" ON "member_placements" ("strategy_id", "symbol");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "member_orders" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL REFERENCES "users"("id") ON DELETE cascade,
	"placement_id" text NOT NULL REFERENCES "member_placements"("id") ON DELETE cascade,
	"strategy_id" text NOT NULL,
	"symbol" text NOT NULL,
	"side" text NOT NULL,
	"entry" real NOT NULL,
	"stop" real NOT NULL,
	"target" real,
	"quantity" real NOT NULL,
	"risk_usd" real NOT NULL,
	"preview" jsonb NOT NULL,
	"reason" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"expires_at" timestamp NOT NULL,
	"decided_at" timestamp,
	"fill_price" real,
	"filled_at" timestamp,
	"current_stop" real,
	"best_price" real,
	"exit_price" real,
	"exit_reason" text,
	"closed_at" timestamp,
	"pnl_usd" real,
	"max_hold_bars" integer,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "member_orders_user_status_idx" ON "member_orders" ("user_id", "status");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "member_credit_ledger" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL REFERENCES "users"("id") ON DELETE cascade,
	"delta" integer NOT NULL,
	"reason" text NOT NULL,
	"ref" text,
	"stripe_session_id" text,
	"payment_intent_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "member_credit_ledger_user_idx" ON "member_credit_ledger" ("user_id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "member_credit_ledger_session_reason" ON "member_credit_ledger" ("stripe_session_id", "reason");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "member_lane_jobs" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL REFERENCES "users"("id") ON DELETE cascade,
	"kind" text NOT NULL,
	"strategy_id" text,
	"prompt" text NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"credits" integer NOT NULL,
	"result" jsonb,
	"error" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"finished_at" timestamp
);
