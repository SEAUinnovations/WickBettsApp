-- 0040: several accounts per broker login, and copy trading
-- (services/autotrade/copy). login_group ties accounts that share one sign-in;
-- a copy group has one leader account and follower accounts that mirror its
-- entries; copy links record each copied (or skipped) trade. autotrade_agreements
-- stores each acceptance of the automated trading terms (insert-only).
ALTER TABLE "autotrade_accounts" ADD COLUMN IF NOT EXISTS "login_group" text;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "autotrade_copy_groups" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"leader_account_id" text NOT NULL REFERENCES "autotrade_accounts"("id") ON DELETE cascade,
	"enabled" boolean DEFAULT false NOT NULL,
	"mirror_exits" boolean DEFAULT true NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "autotrade_copy_followers" (
	"account_id" text PRIMARY KEY NOT NULL REFERENCES "autotrade_accounts"("id") ON DELETE cascade,
	"group_id" text NOT NULL REFERENCES "autotrade_copy_groups"("id") ON DELETE cascade,
	"multiplier" real DEFAULT 1 NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "autotrade_copy_links" (
	"id" text PRIMARY KEY NOT NULL,
	"group_id" text NOT NULL REFERENCES "autotrade_copy_groups"("id") ON DELETE cascade,
	"leader_account_id" text NOT NULL,
	"follower_account_id" text NOT NULL,
	"symbol" text NOT NULL,
	"side" text NOT NULL,
	"leader_entry" real NOT NULL,
	"follower_entry" real,
	"stop_loss" real,
	"take_profit" real,
	"qty" real,
	"status" text NOT NULL,
	"reason" text,
	"leader_key" text,
	"opened_at" timestamp DEFAULT now() NOT NULL,
	"closed_at" timestamp
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "autotrade_copy_links_open_idx" ON "autotrade_copy_links" ("leader_account_id", "status");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "autotrade_agreements" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"version" text NOT NULL,
	"fingerprint" text NOT NULL,
	"typed_name" text NOT NULL,
	"ip" text,
	"user_agent" text,
	"accepted_at" timestamp DEFAULT now() NOT NULL
);
