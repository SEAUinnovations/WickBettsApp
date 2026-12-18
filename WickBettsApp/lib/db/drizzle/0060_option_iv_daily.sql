-- 0060: daily at-the-money implied volatility per ticker (about 30 days out), for IV rank and
-- IV percentile in the options lab (options guide rule 7). Idempotent.
CREATE TABLE IF NOT EXISTS "option_iv_daily" (
  "ticker" text NOT NULL,
  "day" text NOT NULL,
  "iv" double precision NOT NULL,
  "spot" double precision,
  "expiry" text,
  "updated_at" timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "option_iv_daily_key" ON "option_iv_daily" ("ticker", "day");
