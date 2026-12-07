-- 0027: smart-money wallets the crypto bot watches (and fact-checks by their
-- observed round trips), the swaps it saw them make, and the research
-- analyst's fact-checked findings (edge digest, token rumor checks).
CREATE TABLE IF NOT EXISTS "crypto_tracked_wallets" (
	"address" text PRIMARY KEY NOT NULL,
	"label" text,
	"source" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"last_signature" text,
	"stats" jsonb,
	"added_at" timestamp DEFAULT now() NOT NULL,
	"checked_at" timestamp
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "crypto_wallet_swaps" (
	"signature" text PRIMARY KEY NOT NULL,
	"wallet" text NOT NULL,
	"mint" text NOT NULL,
	"side" text NOT NULL,
	"sol" real NOT NULL,
	"tokens" real NOT NULL,
	"at" timestamp NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "crypto_wallet_swaps_wallet_at" ON "crypto_wallet_swaps" ("wallet", "at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "crypto_wallet_swaps_at" ON "crypto_wallet_swaps" ("at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "crypto_research" (
	"id" text PRIMARY KEY NOT NULL,
	"kind" text NOT NULL,
	"subject" text,
	"verdict" text,
	"summary" text NOT NULL,
	"findings" jsonb,
	"sources" jsonb,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "crypto_research_kind_created" ON "crypto_research" ("kind", "created_at");
