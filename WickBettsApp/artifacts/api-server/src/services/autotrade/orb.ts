// Opening range breakout (ORB) with break and retest, on 5m bars.
//
// Each session's opening range is the high and low of its first 30 minutes:
//   indices + crypto: New York cash open, 09:30 America/New_York
//   gold, silver, GBPJPY: London open, 08:00 Europe/London
// A real break needs displacement: a 5m candle that closes beyond the range
// and is big (range ≥ 1.2 × ATR), not a drift through it. The entry is the
// retest: the first later candle that comes back to the broken level, holds
// it (closes back on the breakout side) and hasn't failed (no close back
// inside the range by more than ¼ ATR). Stop just past the retest candle;
// target the larger of 2R or one opening-range height. Only within the first
// 4 hours of the session, one trade per side per session.
//
// Pure (no DB, no network); DST handled with Intl time zones.

import { atr, type Bar, type Side, type TradeIdea } from "./strategy.js";
import type { CanonSymbol } from "./symbols.js";

export interface OrbParams {
  rangeMinutes: number;
  windowMinutes: number;
  /** Breakout candle range must be at least this × ATR(14). */
  displacementAtr: number;
  /** How close (in ATR) the retest must come to the level. */
  retestAtr: number;
  /** Close back inside the range by more than this × ATR = failed break. */
  failAtr: number;
}

export const ORB_DEFAULTS: OrbParams = { rangeMinutes: 30, windowMinutes: 240, displacementAtr: 1.2, retestAtr: 0.15, failAtr: 0.25 };

const SESSION: Record<"ny" | "london", { tz: string; h: number; m: number }> = {
  ny: { tz: "America/New_York", h: 9, m: 30 },
  london: { tz: "Europe/London", h: 8, m: 0 },
};

export function sessionFor(sym: string): "ny" | "london" {
  return ["XAUUSD", "XAGUSD", "GBPJPY", "EURUSD", "GBPUSD", "USDJPY", "AUDUSD", "USDCAD", "USDCHF", "NZDUSD"].includes(sym) ? "london" : "ny";
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function parts(tz: string, t: number): { y: number; mo: number; d: number; wd: string; offsetMin: number } {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "numeric", day: "numeric", weekday: "short", timeZoneName: "shortOffset" });
    fmtCache.set(tz, f);
  }
  const p = Object.fromEntries(f.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  const off = /GMT([+-]\d+)?(?::(\d+))?/.exec(p.timeZoneName ?? "GMT");
  const sign = off?.[1]?.startsWith("-") ? -1 : 1;
  const offsetMin = off?.[1] ? sign * (Math.abs(Number(off[1])) * 60 + Number(off[2] ?? 0)) : 0;
  return { y: Number(p.year), mo: Number(p.month), d: Number(p.day), wd: p.weekday ?? "", offsetMin };
}

/** UTC ms of the most recent session open at or before t (weekdays only), or null on a weekend. */
export function sessionOpenAt(sym: string, t: number): number | null {
  const s = SESSION[sessionFor(sym)];
  for (let back = 0; back < 4; back++) {
    const probe = t - back * 86_400_000;
    const p = parts(s.tz, probe);
    if (p.wd === "Sat" || p.wd === "Sun") continue;
    const open = Date.UTC(p.y, p.mo - 1, p.d, s.h, s.m) - p.offsetMin * 60_000;
    if (open <= t) return open;
  }
  return null;
}

export interface OpeningRange {
  open: number;
  high: number;
  low: number;
}

export function openingRange(bars: Bar[], open: number, p: OrbParams = ORB_DEFAULTS): OpeningRange | null {
  const inRange = bars.filter((b) => b.t >= open && b.t < open + p.rangeMinutes * 60_000);
  if (inRange.length < Math.max(2, Math.floor(p.rangeMinutes / 5) - 1)) return null;
  return { open, high: Math.max(...inRange.map((b) => b.h)), low: Math.min(...inRange.map((b) => b.l)) };
}

/** ORB break-and-retest signal on the last closed 5m bar, or null. */
export function evaluateOrbRetest(bars: Bar[], sym: CanonSymbol | string, p: OrbParams = ORB_DEFAULTS): TradeIdea | null {
  const n = bars.length;
  if (n < 30) return null;
  const last = bars[n - 1]!;
  const open = sessionOpenAt(sym, last.t);
  if (open === null) return null;
  const rangeEnd = open + p.rangeMinutes * 60_000;
  if (last.t < rangeEnd || last.t >= open + p.windowMinutes * 60_000) return null;
  const or = openingRange(bars, open, p);
  if (!or) return null;
  const a = atr(bars, 14)[n - 1]!;
  if (!Number.isFinite(a) || a <= 0) return null;
  const after = bars.map((b, i) => ({ b, i })).filter(({ b }) => b.t >= rangeEnd && b.t < last.t);

  for (const side of ["buy", "sell"] as Side[]) {
    const up = side === "buy";
    const level = up ? or.high : or.low;
    const beyond = (x: number) => (up ? x > level : x < level);
    // 1. Displacement break.
    const brk = after.find(({ b }) => beyond(b.c) && b.h - b.l >= p.displacementAtr * a);
    if (!brk) continue;
    const since = after.filter(({ i }) => i > brk.i);
    // 2. Not failed: no close back inside by more than failAtr.
    const failed = since.some(({ b }) => (up ? b.c < level - p.failAtr * a : b.c > level + p.failAtr * a));
    if (failed) continue;
    // 3. The last bar is the first retest that holds.
    const touches = (b: Bar) => (up ? b.l <= level + p.retestAtr * a : b.h >= level - p.retestAtr * a) && beyond(b.c);
    if (since.some(({ b }) => touches(b))) continue;
    if (!touches(last) || (up ? last.l < level - p.failAtr * a : last.h > level + p.failAtr * a)) continue;
    const stop = up ? last.l - 0.1 * a : last.h + 0.1 * a;
    const stopDistance = Math.abs(last.c - stop);
    if (stopDistance <= 0) continue;
    const orHeight = or.high - or.low;
    return {
      side,
      referencePrice: last.c,
      stopDistance,
      targetDistance: Math.max(2 * stopDistance, orHeight),
      barTime: last.t,
      reason: `Opening range ${up ? "high" : "low"} ${level} broke with a big candle, then retested and held (range ${or.low}–${or.high})`,
    };
  }
  return null;
}
