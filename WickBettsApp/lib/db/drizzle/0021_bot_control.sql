-- 0021: global DEMO/LIVE switch for the admin bots (docs/adr/0013-crypto-bot.md).
CREATE TABLE IF NOT EXISTS "bot_control" (
	"id" text PRIMARY KEY NOT NULL,
	"mode" text DEFAULT 'demo' NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
