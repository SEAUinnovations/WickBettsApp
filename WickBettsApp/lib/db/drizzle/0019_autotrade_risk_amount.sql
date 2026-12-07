-- 0019: risk per trade as a fixed money amount (docs/adr/0012-admin-autotrade.md).
ALTER TABLE "autotrade_accounts" ADD COLUMN IF NOT EXISTS "risk_per_trade_amount" real;
