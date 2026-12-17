// Keeps each market's session levels (open, high, low, close of every Asia / London / New York
// session) in market_session_levels, from the bars the runner already loads. Completed sessions
// are written once; the running one is updated as it goes. sessionLevels.ts has the math.
import { and, desc, eq } from "drizzle-orm";
import { db, marketSessionLevelsTable } from "../../lib/db.js";
import { logger } from "../../lib/logger.js";
import { sessionsOf } from "./sessionLevels.js";
import type { Bar } from "./strategy.js";

const lastWrite = new Map<string, number>();
const EVERY_MS = 10 * 60_000;

/** Upserts the sessions in these closed bars (throttled per market and chart). */
export async function recordSessionLevels(symbol: string, timeframe: string, tfMs: number, bars: Bar[], now = Date.now()): Promise<void> {
  const key = `${symbol}|${timeframe}`;
  if (now - (lastWrite.get(key) ?? 0) < EVERY_MS) return;
  lastWrite.set(key, now);
  const sessions = sessionsOf(bars, tfMs).slice(-6);
  for (const s of sessions) {
    if (s.bars < 2) continue;
    const id = `${symbol}|${timeframe}|${s.session}|${s.start}`;
    const row = { symbol, timeframe, session: s.session, startedAt: new Date(s.start), endedAt: new Date(s.end), open: s.open, high: s.high, low: s.low, close: s.close, updatedAt: new Date() };
    await db
      .insert(marketSessionLevelsTable)
      .values({ id, ...row })
      .onConflictDoUpdate({ target: marketSessionLevelsTable.id, set: { endedAt: row.endedAt, high: row.high, low: row.low, close: row.close, updatedAt: row.updatedAt } })
      .catch((err: unknown) => logger.warn(`[sessions] ${key}: ${err instanceof Error ? err.message : String(err)}`));
  }
}

/** The latest sessions for a market (newest first), for the app. */
export async function latestSessionLevels(symbol: string, timeframe?: string, limit = 12) {
  const where = timeframe ? and(eq(marketSessionLevelsTable.symbol, symbol), eq(marketSessionLevelsTable.timeframe, timeframe)) : eq(marketSessionLevelsTable.symbol, symbol);
  return db.select().from(marketSessionLevelsTable).where(where).orderBy(desc(marketSessionLevelsTable.startedAt)).limit(limit);
}
