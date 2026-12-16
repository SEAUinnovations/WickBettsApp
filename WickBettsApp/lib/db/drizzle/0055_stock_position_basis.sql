-- 0055: the lane and its stat card behind each stock position, as they stood when the bot bought
-- (api-server services/tradeBasis.ts), so an open trade shows why it was taken.
ALTER TABLE "stock_positions" ADD COLUMN IF NOT EXISTS "basis" jsonb;
