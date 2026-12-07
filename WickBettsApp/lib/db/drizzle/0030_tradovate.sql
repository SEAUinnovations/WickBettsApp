-- 0030: Tradovate accounts (provider = 'tradovate'): API key ID and the
-- encrypted API secret. brokerAccountId = Tradovate account id, brokerAccNum = account name.
ALTER TABLE "autotrade_accounts" ADD COLUMN IF NOT EXISTS "api_key_id" text;
--> statement-breakpoint
ALTER TABLE "autotrade_accounts" ADD COLUMN IF NOT EXISTS "api_secret_ciphertext" text;
