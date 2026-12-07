-- 0031: Robinhood Agentic Trading connection and the options agent's proposals.
CREATE TABLE IF NOT EXISTS "broker_connections" (
	"id" text PRIMARY KEY NOT NULL,
	"client_id" text,
	"token_ciphertext" text,
	"connected_at" timestamp,
	"last_error" text,
	"settings" jsonb,
	"tools" jsonb,
	"last_run_at" timestamp,
	"last_run" jsonb,
	"zero_dte_study" jsonb,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "option_proposals" (
	"id" text PRIMARY KEY NOT NULL,
	"action" text NOT NULL,
	"symbol" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"data" jsonb NOT NULL,
	"result" jsonb,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"decided_at" timestamp
);
