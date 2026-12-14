-- 0044: news_overrides.hidden. The schema gained this column (admin-removed
-- articles are hidden from the member feed) without a migration, so every
-- news query in production failed with: column "hidden" does not exist.
ALTER TABLE "news_overrides" ADD COLUMN IF NOT EXISTS "hidden" boolean DEFAULT false NOT NULL;
