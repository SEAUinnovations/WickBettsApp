-- 0042: one DEMO/LIVE switch per bot, plus each bot's evaluation thresholds.
-- Rows "futures", "prop", "crypto" and "options" replace the single "default"
-- switch (kept, unused). Modes are seeded so nothing changes on deploy:
--   futures, crypto  = the old switch's mode
--   prop             = live only if funded Lucid accounts were already trading
--                      (prop DEMO now means evaluation accounts only)
--   options          = live (the Robinhood desks still need their own paper record)
ALTER TABLE "bot_control" ADD COLUMN IF NOT EXISTS "rules" jsonb;
--> statement-breakpoint
INSERT INTO "bot_control" ("id", "mode")
SELECT b.id, COALESCE((SELECT "mode" FROM "bot_control" WHERE "id" = 'default'), 'demo')
FROM (VALUES ('futures'), ('crypto')) AS b(id)
ON CONFLICT ("id") DO NOTHING;
--> statement-breakpoint
INSERT INTO "bot_control" ("id", "mode")
SELECT 'prop',
  CASE WHEN COALESCE((SELECT "mode" FROM "bot_control" WHERE "id" = 'default'), 'demo') = 'demo'
        AND EXISTS (SELECT 1 FROM "autotrade_accounts" WHERE "prop_firm" IS NOT NULL AND "enabled" = true AND ("prop_phase" = 'funded' OR "prop_plan" = 'direct'))
       THEN 'live' ELSE 'demo' END
ON CONFLICT ("id") DO NOTHING;
--> statement-breakpoint
INSERT INTO "bot_control" ("id", "mode") VALUES ('options', 'live') ON CONFLICT ("id") DO NOTHING;
