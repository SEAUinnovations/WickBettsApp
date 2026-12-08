-- 0034: options desk limits: 5 entries and 5 exits a day, up to 10 open.
UPDATE "broker_connections" SET "settings" = COALESCE("settings", '{}'::jsonb) || '{"maxNewPerDay":5,"maxExitsPerDay":5,"maxOpen":10}'::jsonb WHERE "id" = 'robinhood';
