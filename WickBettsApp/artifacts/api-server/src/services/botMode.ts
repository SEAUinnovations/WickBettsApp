// The global DEMO ↔ LIVE switch for the admin bots (docs/adr/0013-crypto-bot.md).
// DEMO: GenesisFX demo accounts trade; the crypto bot paper-trades.
// LIVE: only GenesisFX live accounts trade; the crypto bot uses real SOL.

import { eq } from "drizzle-orm";
import { db, botControlTable } from "../lib/db.js";

export type { BotMode } from "./botModeRules.js";
import type { BotMode } from "./botModeRules.js";

let cache: { at: number; mode: BotMode } | null = null;

export async function getBotMode(): Promise<BotMode> {
  if (cache && Date.now() - cache.at < 10_000) return cache.mode;
  const [row] = await db.select().from(botControlTable).where(eq(botControlTable.id, "default"));
  const mode: BotMode = row?.mode === "live" ? "live" : "demo";
  cache = { at: Date.now(), mode };
  return mode;
}

export async function writeBotMode(mode: BotMode): Promise<void> {
  await db
    .insert(botControlTable)
    .values({ id: "default", mode, updatedAt: new Date() })
    .onConflictDoUpdate({ target: botControlTable.id, set: { mode, updatedAt: new Date() } });
  cache = { at: Date.now(), mode };
}

export { accountTradesIn, liveReadiness, cryptoChecks, cryptoRecordRows, CRYPTO_RECORD_STRATEGIES, futuresChecks, withTrackRecord, READINESS, type SideReadiness, type ReadinessCheck } from "./botModeRules.js";
