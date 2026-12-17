-- 0059: each market's session levels (open, high, low, close of every Asia / London / New York
-- session, per chart), kept for break & retest entries; and which bot a member's strategy is
-- attached under (member "Build your bot" dock). Idempotent.
CREATE TABLE IF NOT EXISTS "market_session_levels" (
  "id" text PRIMARY KEY,
  "symbol" text NOT NULL,
  "timeframe" text NOT NULL,
  "session" text NOT NULL,
  "started_at" timestamptz NOT NULL,
  "ended_at" timestamptz NOT NULL,
  "open" double precision NOT NULL,
  "high" double precision NOT NULL,
  "low" double precision NOT NULL,
  "close" double precision NOT NULL,
  "updated_at" timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS "market_session_levels_key" ON "market_session_levels" ("symbol", "timeframe", "session", "started_at");
CREATE INDEX IF NOT EXISTS "market_session_levels_symbol_time" ON "market_session_levels" ("symbol", "started_at");
ALTER TABLE "member_strategies" ADD COLUMN IF NOT EXISTS "bot" text;
