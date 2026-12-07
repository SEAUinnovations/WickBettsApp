-- 0022: start the pump.fun bot's demo (paper trading on live pump.fun data),
-- as the owner asked. Only flips it on while it's in paper mode; never touches
-- live trading. Turn it off any time from the admin screen.
INSERT INTO "crypto_bot_settings" ("id", "enabled") VALUES ('default', true)
ON CONFLICT ("id") DO UPDATE SET "enabled" = true, "updated_at" = now()
WHERE "crypto_bot_settings"."mode" = 'paper';
