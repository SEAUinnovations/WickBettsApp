import { pgTable, text, timestamp } from "drizzle-orm/pg-core";

/**
 * This server's identity in SEAU PostQ (post-quantum handshakes): one row,
 * id "api". The ML-KEM-768 secret key is encrypted with secretBox and never
 * leaves the process; PostQ only ever sees the public key.
 */
export const postqNodeTable = pgTable("postq_node", {
  id: text("id").primaryKey(),
  publicKey: text("public_key").notNull(),
  secretKeyCiphertext: text("secret_key_ciphertext").notNull(),
  fingerprint: text("fingerprint").notNull(),
  /** PostQ's node id once registered with an organization API key. */
  nodeId: text("node_id"),
  registeredAt: timestamp("registered_at"),
  lastHandshakeAt: timestamp("last_handshake_at"),
  lastError: text("last_error"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export type PostqNode = typeof postqNodeTable.$inferSelect;
