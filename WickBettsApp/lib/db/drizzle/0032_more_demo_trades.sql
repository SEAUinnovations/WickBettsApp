-- 0032: demo accounts were capped at 1 open position and 3 trades a day, so one
-- open trade blocked every other symbol. Demo gets 5 open (still one per symbol)
-- and 15 a day; the daily loss limit still stops the day. Live is not touched.
UPDATE "autotrade_accounts" SET "max_open_positions" = 5 WHERE "environment" = 'demo' AND "max_open_positions" < 5;
--> statement-breakpoint
UPDATE "autotrade_accounts" SET "max_trades_per_day" = 15 WHERE "environment" = 'demo' AND "max_trades_per_day" < 15;
