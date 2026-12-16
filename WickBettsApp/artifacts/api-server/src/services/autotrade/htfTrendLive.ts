// Live side of the never-against-the-trend rule (htfTrend.ts): 1H bars per market,
// fetched once an hour (2 minutes after the close), rolled up to 4H for 1H / 4H lanes.

import { HTF_TREND, htfMsFor, htfTrend, htfTrendGate, rollUpClosed, type HtfTrend } from "./htfTrend.js";
import type { Bar, Side } from "./strategy.js";

const HOUR = 3_600_000;
const cache = new Map<string, { hour: number; bars: Bar[] }>();

/**
 * The trend for a lane, or null when the lane is already on the trend timeframe or
 * history is too short. Throws if the bars can't be fetched (the caller blocks: no
 * trend read, no trade).
 */
export async function liveHtfTrend(key: string, tfMs: number, nowMs: number, fetch1h: (fromMs: number, toMs: number) => Promise<Bar[]>): Promise<HtfTrend | null> {
  const ms = htfMsFor(tfMs);
  if (ms <= tfMs) return null;
  const hour = Math.floor((nowMs - 120_000) / HOUR);
  let hit = cache.get(key);
  if (!hit || hit.hour !== hour) {
    const raw = await fetch1h(nowMs - (HTF_TREND.fetch1hBars + 12) * HOUR, nowMs);
    hit = { hour, bars: rollUpClosed([...raw].sort((a, b) => a.t - b.t), HOUR, nowMs) };
    cache.set(key, hit);
    if (cache.size > 500) cache.delete(cache.keys().next().value!);
  }
  const h = ms === HOUR ? hit.bars : rollUpClosed(hit.bars, ms, nowMs);
  return htfTrend(h.slice(-160), ms === HOUR ? "1H" : "4H");
}

/** The gate for a live entry: blocks against the trend, and when the trend can't be read. */
export async function liveTrendGate(key: string, tfMs: number, nowMs: number, side: Side, fetch1h: (fromMs: number, toMs: number) => Promise<Bar[]>): Promise<{ ok: boolean; reason: string; trend: HtfTrend | null }> {
  let trend: HtfTrend | null;
  try {
    trend = await liveHtfTrend(key, tfMs, nowMs, fetch1h);
  } catch (err) {
    return { ok: false, reason: `Can't read the 1H trend (${err instanceof Error ? err.message : String(err)}): no trade without it`, trend: null };
  }
  if (!trend) return { ok: true, reason: "", trend: null };
  const g = htfTrendGate(trend, side);
  return { ...g, trend };
}
