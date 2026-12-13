-- 0041: crypto bot v5. Majors playbook (4h trend breakouts on BTC, ETH, SOL and
-- Solana blue chips) starts paper testing at half size. The memecoin playbooks
-- go back to study (shadow trades only): 66 closed paper trades Dec 7-13
-- averaged -9.5% (t = -2.31), a negative edge. They return to paper trading
-- only when their shadow record clears the study -> test bar.
INSERT INTO "crypto_playbooks" ("id", "stage", "note") VALUES
	('majors', 'test', 'v5: 4h trend breakouts on majors; backtest +0.24R/trade (PF 1.84 in R, out-of-sample PF 1.57). Paper testing at half size.')
ON CONFLICT ("id") DO NOTHING;
--> statement-breakpoint
UPDATE "crypto_playbooks" SET "stage" = 'study', "note" = 'v5: paper record showed a negative edge (66 trades, -9.5%/trade, t = -2.31). Shadow trades only until the shadow record earns test.', "updated_at" = now()
WHERE "id" IN ('new_launch', 'trending');
