// DEMO ↔ LIVE switches, one per bot (Futures, Prop, Crypto, Options), and each
// bot's evaluation thresholds (services/liveGates.ts). Stored in bot_control,
// one row per bot (migration 0042).
//
//   futures  DEMO: demo-environment GenesisFX/Tradovate accounts; LIVE: live-environment accounts
//   prop     DEMO: Lucid evaluation accounts only; LIVE: funded accounts too
//   crypto   DEMO: paper; LIVE: real SOL/USDC from the bot wallet
//   options  DEMO: Alpaca paper lab only; LIVE: Robinhood desks may trade horizons that passed
//
// A bot moves to LIVE only through POST /api/admin/mode, which checks that
// bot's record against its thresholds first.

import { inArray } from "drizzle-orm";
import { db, botControlTable } from "../lib/db.js";
import { BOTS, resolveRules, type BotId, type ResolvedRules, type RuleValues } from "./liveGates.js";

export type { BotMode } from "./botModeRules.js";
import type { BotMode } from "./botModeRules.js";
export type { BotId } from "./liveGates.js";

let cache: { at: number; rows: Map<string, { mode: BotMode; rules: unknown }> } | null = null;

async function rows(): Promise<Map<string, { mode: BotMode; rules: unknown }>> {
  if (cache && Date.now() - cache.at < 10_000) return cache.rows;
  const all = (await db.select().from(botControlTable).where(inArray(botControlTable.id, [...BOTS, "default"]))) as Array<{ id: string; mode: string; rules: unknown }>;
  const map = new Map(all.map((r) => [r.id, { mode: (r.mode === "live" ? "live" : "demo") as BotMode, rules: r.rules ?? null }]));
  cache = { at: Date.now(), rows: map };
  return map;
}

/** One bot's mode. Before migration 0042 runs, falls back to the old single switch. */
export async function getBotMode(bot: BotId): Promise<BotMode> {
  const r = await rows();
  return r.get(bot)?.mode ?? r.get("default")?.mode ?? "demo";
}

export async function getAllModes(): Promise<Record<BotId, BotMode>> {
  const out = {} as Record<BotId, BotMode>;
  for (const b of BOTS) out[b] = await getBotMode(b);
  return out;
}

export async function writeBotMode(bot: BotId, mode: BotMode): Promise<void> {
  await db
    .insert(botControlTable)
    .values({ id: bot, mode, updatedAt: new Date() })
    .onConflictDoUpdate({ target: botControlTable.id, set: { mode, updatedAt: new Date() } });
  cache = null;
}

export async function getBotRules(bot: BotId): Promise<ResolvedRules> {
  const r = await rows();
  return resolveRules(bot, r.get(bot)?.rules ?? null);
}

export async function writeBotRules(bot: BotId, values: RuleValues): Promise<void> {
  const current = await getBotMode(bot);
  await db
    .insert(botControlTable)
    .values({ id: bot, mode: current, rules: values as any, updatedAt: new Date() })
    .onConflictDoUpdate({ target: botControlTable.id, set: { rules: values as any, updatedAt: new Date() } });
  cache = null;
}

/** Saved (unresolved) rules, for applying a patch. */
export async function savedBotRules(bot: BotId): Promise<unknown> {
  return (await rows()).get(bot)?.rules ?? null;
}

export async function cryptoPaperOrLive(): Promise<"paper" | "live"> {
  return (await getBotMode("crypto").catch(() => "demo")) === "live" ? "live" : "paper";
}

export const _clearModeCache = () => {
  cache = null;
};

export { accountTradesIn, liveReadiness, cryptoChecks, cryptoRecordRows, CRYPTO_RECORD_STRATEGIES, futuresChecks, propChecks, withTrackRecord, READINESS, type SideReadiness, type ReadinessCheck } from "./botModeRules.js";
export { accountTradesInMode } from "./liveGates.js";
