-- 0026: keep the TradeLocker session (encrypted) across restarts so each
-- deploy doesn't log in again; logins count heavily against TradeLocker's
-- Cloudflare rate limit.
ALTER TABLE "autotrade_accounts" ADD COLUMN IF NOT EXISTS "session_ciphertext" text;
