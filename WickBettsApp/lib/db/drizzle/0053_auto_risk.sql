-- 0053: auto risk engine state (peak cash, on/off, latest plan) per broker account.
ALTER TABLE "autotrade_accounts" ADD COLUMN IF NOT EXISTS "risk_state" jsonb;
