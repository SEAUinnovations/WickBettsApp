-- 0045: majors pilot settings. Risk per trade (% of the bot's equity) and the
-- most majors open at once, so a live pilot can start small (0.25%, 1 open)
-- and step up without a code change. Defaults match the backtested rules.
ALTER TABLE "crypto_bot_settings" ADD COLUMN IF NOT EXISTS "majors_risk_pct" real DEFAULT 1 NOT NULL;
--> statement-breakpoint
ALTER TABLE "crypto_bot_settings" ADD COLUMN IF NOT EXISTS "majors_max_open" integer DEFAULT 4 NOT NULL;
