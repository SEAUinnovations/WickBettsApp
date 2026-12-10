-- 0038: bot watchlists chosen in the app (options lab / desks first).
CREATE TABLE IF NOT EXISTS "bot_watchlists" (
	"id" text PRIMARY KEY NOT NULL,
	"tickers" jsonb NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
