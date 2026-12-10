// Finished "Sign in with Tradovate" sign-ins waiting for the admin to pick
// which accounts to add (routes/autotrade.ts). In memory only: a restart
// simply means signing in again.

import type { TvEnvironment } from "./tradovate.js";

/**
 * A finished Sign in with Tradovate waiting for the admin to pick accounts.
 * Only the admin who started the sign-in can see or use it; the token stays
 * encrypted and is dropped after 15 minutes or once used.
 */
export interface PendingConnect {
  id: string;
  userId: string;
  env: TvEnvironment;
  label: string | null;
  tokenCiphertext: string;
  accounts: Array<{ id: string; name: string; existingId: string | null; existingLabel: string | null }>;
  at: number;
}
export const pendingConnects = new Map<string, PendingConnect>();
export const PENDING_MS = 15 * 60_000;
export function prunePending() {
  for (const [k, v] of pendingConnects) if (Date.now() - v.at > PENDING_MS) pendingConnects.delete(k);
}


/** How many sign-ins this admin has waiting. */
export function pendingCountFor(userId: string): number {
  prunePending();
  return [...pendingConnects.values()].filter((p) => p.userId === userId).length;
}
