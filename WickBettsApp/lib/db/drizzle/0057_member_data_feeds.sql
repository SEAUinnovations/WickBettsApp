-- 0057: members bring their own market-data key (Twelve Data, Massive, Alpaca,
-- Databento); encrypted, one per member.
CREATE TABLE IF NOT EXISTS "member_data_feeds" (
  "user_id" text PRIMARY KEY NOT NULL REFERENCES "users"("id") ON DELETE CASCADE,
  "provider" text NOT NULL,
  "key_ciphertext" text NOT NULL,
  "secret_ciphertext" text,
  "plan" text,
  "status" text DEFAULT 'ok' NOT NULL,
  "last_error" text,
  "verified_at" timestamp,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL
);
