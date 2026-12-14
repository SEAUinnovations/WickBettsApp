-- Dec 14 2026: WICKBOT's loss-limit flatten closed trades whose P&L was estimated
-- low; the $60.29 gap to the real cash was logged as a withdrawal. Reverse it so the
-- cash-flow tracker re-reads the gap and corrects those trades' P&L instead.
UPDATE "autotrade_accounts"
SET "withdrawals_usd" = GREATEST(0, "withdrawals_usd" - 60.29), "pending_cash_flow" = NULL
WHERE "label" = 'WICKBOT' AND "environment" = 'live' AND "withdrawals_usd" >= 60.28;
