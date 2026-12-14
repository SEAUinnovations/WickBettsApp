// One-time move of stored secrets onto AUTOTRADE_ENCRYPTION_KEY.
//
// Until that variable is set, secrets (broker passwords and sessions, API
// secrets, the crypto bot wallet key, two-factor secrets, the Robinhood token)
// are encrypted with a key derived from CLERK_SECRET_KEY ("v1d"). Rotating the
// Clerk key would then make all of them unreadable, the wallet key included.
// Once AUTOTRADE_ENCRYPTION_KEY is set, this runs at startup and re-encrypts
// every "v1d" value as "v1", checking each one decrypts back to the same text
// before it is saved. It's safe to run on every boot: nothing left = no work.

import { sql } from "drizzle-orm";
import { db } from "./db.js";
import { logger } from "./logger.js";
import { decryptSecret, encryptSecret, encryptionKeySource } from "./secretBox.js";

/** Table, primary key and encrypted columns. */
export const SECRET_COLUMNS: Array<{ table: string; id: string; columns: string[] }> = [
  { table: "autotrade_accounts", id: "id", columns: ["password_ciphertext", "session_ciphertext", "api_secret_ciphertext"] },
  { table: "crypto_bot_settings", id: "id", columns: ["wallet_secret_ciphertext", "wallet_pending_ciphertext", "mfa_secret_ciphertext", "mfa_pending_ciphertext"] },
  { table: "broker_connections", id: "id", columns: ["token_ciphertext"] },
  { table: "postq_node", id: "id", columns: ["secret_key_ciphertext"] },
];

import { rekeyValue } from "./rekeyCore.js";
export { rekeyValue } from "./rekeyCore.js";

export interface RekeySummary {
  ran: boolean;
  moved: number;
  failed: Array<{ table: string; column: string; id: string; error: string }>;
  reason?: string;
}

export async function rekeySecrets(): Promise<RekeySummary> {
  if (encryptionKeySource() !== "explicit") return { ran: false, moved: 0, failed: [], reason: "AUTOTRADE_ENCRYPTION_KEY not set" };
  const summary: RekeySummary = { ran: true, moved: 0, failed: [] };
  for (const t of SECRET_COLUMNS) {
    for (const col of t.columns) {
      let rows: Array<{ id: string; v: string }>;
      try {
        const r = await db.execute(sql`SELECT ${sql.identifier(t.id)}::text AS id, ${sql.identifier(col)} AS v FROM ${sql.identifier(t.table)} WHERE ${sql.identifier(col)} LIKE 'v1d:%'`);
        rows = (r as unknown as { rows: Array<{ id: string; v: string }> }).rows ?? [];
      } catch (err) {
        // A table that doesn't exist yet (fresh database) has nothing to move.
        logger.warn(`[rekey] ${t.table}.${col}: ${err instanceof Error ? err.message : String(err)}`);
        continue;
      }
      for (const row of rows) {
        const res = rekeyValue(row.v, decryptSecret, encryptSecret);
        if (!res.ok) {
          summary.failed.push({ table: t.table, column: col, id: row.id, error: res.error });
          continue;
        }
        // Only replace the exact value read, so a concurrent change wins.
        await db.execute(sql`UPDATE ${sql.identifier(t.table)} SET ${sql.identifier(col)} = ${res.value} WHERE ${sql.identifier(t.id)}::text = ${row.id} AND ${sql.identifier(col)} = ${row.v}`);
        summary.moved++;
      }
    }
  }
  return summary;
}
