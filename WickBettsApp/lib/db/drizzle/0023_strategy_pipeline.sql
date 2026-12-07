-- 0023: built-in strategy pipeline. The bot manages one strategy row per
-- playbook × symbol ("lane"), grades it on recent history, and only enables
-- the lanes with a proven edge. Hand-made strategies stay but are switched
-- off: the pipeline decides what trades.
ALTER TABLE "autotrade_strategies" ADD COLUMN IF NOT EXISTS "managed" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "autotrade_strategies" ADD COLUMN IF NOT EXISTS "playbook" text;
--> statement-breakpoint
ALTER TABLE "autotrade_strategies" ADD COLUMN IF NOT EXISTS "stage" text DEFAULT 'manual' NOT NULL;
--> statement-breakpoint
ALTER TABLE "autotrade_strategies" ADD COLUMN IF NOT EXISTS "stage_reason" text;
--> statement-breakpoint
ALTER TABLE "autotrade_strategies" ADD COLUMN IF NOT EXISTS "stats" jsonb;
--> statement-breakpoint
ALTER TABLE "autotrade_strategies" ADD COLUMN IF NOT EXISTS "graded_at" timestamp;
--> statement-breakpoint
UPDATE "autotrade_strategies" SET "enabled" = false WHERE "managed" = false;
