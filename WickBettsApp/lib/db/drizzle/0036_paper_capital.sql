-- 0036: starting capital for demo / paper bots (e.g. $500 per bot).
CREATE TABLE IF NOT EXISTS "paper_capital" (
	"id" text PRIMARY KEY NOT NULL,
	"start_usd" real NOT NULL,
	"reset_at" timestamp DEFAULT now() NOT NULL,
	"last_equity" real,
	"broker_equity" real,
	"meta" jsonb,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
