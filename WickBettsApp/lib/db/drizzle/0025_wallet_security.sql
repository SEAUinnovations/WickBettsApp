-- 0025: bot wallet names, backup confirmation, authenticator (TOTP) MFA,
-- a verified owner wallet (Phantom / MetaMask / Solflare) for funding, and a
-- pending slot so a new key only goes live after the admin proves they saved it.
ALTER TABLE "crypto_bot_settings" ADD COLUMN IF NOT EXISTS "wallet_label" text;
--> statement-breakpoint
ALTER TABLE "crypto_bot_settings" ADD COLUMN IF NOT EXISTS "paper_label" text;
--> statement-breakpoint
ALTER TABLE "crypto_bot_settings" ADD COLUMN IF NOT EXISTS "wallet_backed_up_at" timestamp;
--> statement-breakpoint
ALTER TABLE "crypto_bot_settings" ADD COLUMN IF NOT EXISTS "wallet_pending_public_key" text;
--> statement-breakpoint
ALTER TABLE "crypto_bot_settings" ADD COLUMN IF NOT EXISTS "wallet_pending_ciphertext" text;
--> statement-breakpoint
ALTER TABLE "crypto_bot_settings" ADD COLUMN IF NOT EXISTS "mfa_enabled" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "crypto_bot_settings" ADD COLUMN IF NOT EXISTS "mfa_secret_ciphertext" text;
--> statement-breakpoint
ALTER TABLE "crypto_bot_settings" ADD COLUMN IF NOT EXISTS "mfa_pending_ciphertext" text;
--> statement-breakpoint
ALTER TABLE "crypto_bot_settings" ADD COLUMN IF NOT EXISTS "owner_wallet" text;
--> statement-breakpoint
ALTER TABLE "crypto_bot_settings" ADD COLUMN IF NOT EXISTS "owner_wallet_name" text;
--> statement-breakpoint
ALTER TABLE "crypto_bot_settings" ADD COLUMN IF NOT EXISTS "owner_wallet_verified_at" timestamp;
