-- 0037: crypto bot v3: shadow trades (evidence) and playbook stages.
CREATE TABLE IF NOT EXISTS "crypto_shadow" (
	"id" text PRIMARY KEY NOT NULL,
	"mint" text NOT NULL,
	"symbol" text NOT NULL,
	"strategy" text NOT NULL,
	"passed" boolean DEFAULT false NOT NULL,
	"pair_address" text,
	"entry_price_sol" real NOT NULL,
	"path" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"features" jsonb,
	"status" text DEFAULT 'tracking' NOT NULL,
	"result" jsonb,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "crypto_shadow_status_idx" ON "crypto_shadow" ("status");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "crypto_playbooks" (
	"id" text PRIMARY KEY NOT NULL,
	"stage" text NOT NULL,
	"stats" jsonb,
	"note" text,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
INSERT INTO "crypto_playbooks" ("id", "stage", "note") VALUES
	('new_launch', 'study', 'Paused from paper trading: v3 rules start in study (shadow trades only).'),
	('trending', 'test', 'v3 rules: paper trading at half size while the record builds.')
ON CONFLICT ("id") DO NOTHING;
