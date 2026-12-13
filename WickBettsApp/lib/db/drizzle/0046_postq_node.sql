-- 0046: this server's SEAU PostQ node identity (ML-KEM-768 key pair; the
-- secret key is encrypted with secretBox and never sent anywhere).
CREATE TABLE IF NOT EXISTS "postq_node" (
	"id" text PRIMARY KEY NOT NULL,
	"public_key" text NOT NULL,
	"secret_key_ciphertext" text NOT NULL,
	"fingerprint" text NOT NULL,
	"node_id" text,
	"registered_at" timestamp,
	"last_handshake_at" timestamp,
	"last_error" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
