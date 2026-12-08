-- 0032: demo accounts were capped at 1 open position, so one open trade blocked
-- every other symbol. Demo gets the full 10 (still one per symbol). The daily
-- trade-count cap is gone in code; the daily loss limit still stops the day.
-- Live accounts' open-position limit is not touched.
UPDATE "autotrade_accounts" SET "max_open_positions" = 10 WHERE "environment" = 'demo' AND "max_open_positions" < 10;
