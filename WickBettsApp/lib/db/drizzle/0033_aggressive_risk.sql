-- 0033: every account (demo and live, as chosen by the admin) moves to the
-- Aggressive risk level: 10% a trade, −30% daily stop, 3 open positions.
UPDATE "autotrade_accounts" SET "risk_profile" = 'aggressive', "risk_per_trade_pct" = 10, "risk_per_trade_amount" = NULL, "max_daily_loss_pct" = 30, "max_open_positions" = 3;
