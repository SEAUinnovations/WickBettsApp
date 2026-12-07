-- 0029: demo accounts still on the 0.1-lot default cap get 100 lots, so the
-- risk % (not the cap) sizes trades (0.1 lot kept demo trades at cents of risk).
-- Live accounts are not touched.
UPDATE "autotrade_accounts" SET "max_lots_per_order" = 100 WHERE "environment" = 'demo' AND "max_lots_per_order" <= 0.1;
