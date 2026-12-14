-- 0048: ASHHEADS season one (docs/adr/0018-ashheads-mint.md).
-- ashheads: every purchase attempt; a layer combination is taken while its row
-- isn't expired. member_wallets: wallets a member proved they own by signing.
-- member_profiles gains the free plain bot's two colors.
CREATE TABLE IF NOT EXISTS "ashheads" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"kind" text NOT NULL,
	"status" text DEFAULT 'reserved' NOT NULL,
	"traits" jsonb NOT NULL,
	"combo_hash" text NOT NULL,
	"number" integer,
	"price_usd" real NOT NULL,
	"price_lamports" bigint,
	"sol_usd" real,
	"buyer_wallet" text,
	"asset_address" text,
	"message_hash" text,
	"tx_signature" text,
	"metadata_uri" text,
	"media" jsonb,
	"owner_wallet" text,
	"reserved_until" timestamp NOT NULL,
	"minted_at" timestamp,
	"error" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "ashheads" ADD CONSTRAINT "ashheads_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "ashheads_combo_live_uq" ON "ashheads" USING btree ("combo_hash") WHERE status <> 'expired';
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "ashheads_number_live_uq" ON "ashheads" USING btree ("number") WHERE status <> 'expired' AND number IS NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "ashheads_asset_uq" ON "ashheads" USING btree ("asset_address");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ashheads_user_idx" ON "ashheads" USING btree ("user_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ashheads_status_idx" ON "ashheads" USING btree ("status");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "member_wallets" (
	"address" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"message" text NOT NULL,
	"signature" text NOT NULL,
	"display_asset" text,
	"linked_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "member_wallets" ADD CONSTRAINT "member_wallets_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "member_wallets_user_idx" ON "member_wallets" USING btree ("user_id");
--> statement-breakpoint
ALTER TABLE "member_profiles" ADD COLUMN IF NOT EXISTS "bot_head_color" text;
--> statement-breakpoint
ALTER TABLE "member_profiles" ADD COLUMN IF NOT EXISTS "bot_top_color" text;
