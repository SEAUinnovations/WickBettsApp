// Fixed-range volume profiles as key levels (owner, Dec 16): where volume traded over the
// past MONTH and the past WEEK, from hourly candles. Each profile gives its point of control
// (POC), value-area high / low (VAH / VAL) and its high-volume nodes (HVN): the prices the
// market spent the most volume at, which act as support and resistance.
//
// keyLevels (candles.ts) adds these to the levels it reads from the lane's own bars, so every
// reader that uses key levels sees them: candlesticks and liquidity grabs at a level, the
// setup edge's price action, the Asia level reversal, targets.
//
// The levels at time t use only hourly bars that closed before t (no look-ahead), so backtests
// see what the live bot would have seen. Hourly bars are registered per market by the live
// runner (refreshed hourly) and by the pipeline before it backtests (its 1H history).
//
// The market is set around each synchronous evaluation with withProfileSymbol(), so the pure
// readers don't need a symbol argument threaded through them.

import { volumeProfile, type VBar } from "./volume.js";

const HOUR = 3_600_000;
const DAY = 86_400_000;

export const RANGE_PROFILE = {
  ranges: [
    { label: "1M", days: 30, hvns: 3 },
    { label: "1W", days: 7, hvns: 2 },
  ],
  bins: 48,
  /** An HVN: a local peak holding at least this × the average bin volume. */
  hvnFactor: 1.5,
  /** Hourly bars needed in a range before its profile counts. */
  minBars: { "1M": 200, "1W": 60 } as Record<string, number>,
} as const;

export interface RangeLevel {
  price: number;
  label: string;
}

const series = new Map<string, VBar[]>();
const cache = new Map<string, RangeLevel[]>();
let current: string | null = null;

/** Adds hourly bars for a market (merged by time, oldest first). */
export function registerProfileBars(symbol: string, hourly: VBar[]): void {
  if (!hourly.length) return;
  const byT = new Map<number, VBar>((series.get(symbol) ?? []).map((b) => [b.t, b]));
  for (const b of hourly) byT.set(b.t, b);
  const merged = [...byT.values()].sort((a, b) => a.t - b.t);
  // Keep at most ~250 days.
  series.set(symbol, merged.slice(-6000));
  for (const k of [...cache.keys()]) if (k.startsWith(`${symbol}|`)) cache.delete(k);
}

/** The registered hourly bars for a market (oldest first). */
export function profileSeries(symbol: string): VBar[] {
  return series.get(symbol) ?? [];
}

/** Last time hourly bars were registered for a market (ms), or 0. */
export function profileBarsNewest(symbol: string): number {
  const s = series.get(symbol);
  return s?.length ? s[s.length - 1]!.t : 0;
}

/** Runs fn with `symbol` as the market for range-profile levels (synchronous only). */
export function withProfileSymbol<T>(symbol: string | null | undefined, fn: () => T): T {
  const prev = current;
  current = symbol ?? null;
  try {
    return fn();
  } finally {
    current = prev;
  }
}

/** The month and week profile levels at time t for the current market (none when unknown). */
export function rangeProfileLevels(t: number, symbol: string | null = current): RangeLevel[] {
  if (!symbol) return [];
  const s = series.get(symbol);
  if (!s?.length) return [];
  const hour = Math.floor(t / HOUR);
  const key = `${symbol}|${hour}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const end = hour * HOUR; // bars that closed by the start of this hour
  const out: RangeLevel[] = [];
  for (const r of RANGE_PROFILE.ranges) {
    const from = end - r.days * DAY;
    const bars = s.filter((b) => b.t >= from && b.t + HOUR <= end);
    if (bars.length < (RANGE_PROFILE.minBars[r.label] ?? 0)) continue;
    const p = volumeProfile(bars, RANGE_PROFILE.bins);
    if (!p) continue;
    out.push({ price: p.poc, label: `${r.label} POC` }, { price: p.vah, label: `${r.label} VAH` }, { price: p.val, label: `${r.label} VAL` });
    const avg = p.bins.reduce((x, b) => x + b.v, 0) / p.bins.length;
    const peaks = p.bins
      .map((b, i) => ({ ...b, i }))
      .filter((b) => b.v >= RANGE_PROFILE.hvnFactor * avg && (b.i === 0 || b.v >= p.bins[b.i - 1]!.v) && (b.i === p.bins.length - 1 || b.v >= p.bins[b.i + 1]!.v))
      .filter((b) => Math.abs(b.price - p.poc) > (p.bins[1]!.price - p.bins[0]!.price) * 1.5)
      .sort((a, b) => b.v - a.v)
      .slice(0, r.hvns);
    for (const h of peaks) out.push({ price: h.price, label: `${r.label} HVN` });
  }
  cache.set(key, out);
  if (cache.size > 5000) cache.delete(cache.keys().next().value!);
  return out;
}

/** For tests. */
export function _resetRangeProfiles(): void {
  series.clear();
  cache.clear();
  current = null;
}
