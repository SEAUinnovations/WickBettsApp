// Entry agent: 20 / 50 SMA pullbacks and rejections (owner, Dec 17 2026). Playbooks
// sma_entry_5m / sma_entry_15m. It does one thing: wait for price to come back to the
// trend's moving average and take the entry only when that average holds.
//
//   Trend      long: SMA20 above SMA50, SMA50 rising over the last slopeBars bars and the close
//              above SMA50. Shorts mirror (SMA20 below SMA50, SMA50 falling, close below it).
//   Pullback   the signal bar (or the bar before it) reached the 20 SMA or the 50 SMA: its low
//              within touchAtr × ATR of the average (long), or through it.
//   Rejection  the signal bar closed back on the trend side of the average it touched, in the
//              trend's direction (green for a long), with a rejection wick of at least minWick of
//              its range on the pullback side, or closed in the top closeZone of its range.
//              The same thing seen from the other side: in a downtrend, a rally into the 20 / 50
//              SMA that gets rejected is the short.
//   Not chased the close is at most maxExtAtr × ATR past the average it bounced from.
//   Stop       past the pullback's extreme and the average, stopPadAtr × ATR beyond; only
//              minStopAtr–maxStopAtr × ATR wide.
//   Target     the lane's R (2R); break-even, trailing and small account mode as every bot.
// Pure (smaEntry.test.ts); the runner's entry checks (1H trend, spreads, edge) still decide live.

import { sma } from "./sma.js";
import { atr, type Bar, type Side, type TradeIdea } from "./strategy.js";

export const SMA_ENTRY = {
  /** Bump when these rules change: the lanes are backtested again. */
  version: 1,
  fast: 20,
  slow: 50,
  atrPeriod: 14,
  slopeBars: 10,
  touchAtr: 0.15,
  minWick: 0.35,
  closeZone: 0.4,
  maxExtAtr: 1.0,
  stopPadAtr: 0.15,
  minStopAtr: 0.3,
  maxStopAtr: 2.0,
  rr: 2,
} as const;

export function evaluateSmaEntry(bars: Bar[], rr: number = SMA_ENTRY.rr): TradeIdea | null {
  const R = SMA_ENTRY;
  if (bars.length < R.slow + R.slopeBars + 3) return null;
  const i = bars.length - 1;
  const bar = bars[i]!;
  const prev = bars[i - 1]!;
  const closes = bars.map((b) => b.c);
  const f = sma(closes, R.fast);
  const s = sma(closes, R.slow);
  const a = atr(bars, R.atrPeriod)[i];
  const fi = f[i], si = s[i], sOld = s[i - R.slopeBars], fp = f[i - 1], sp = s[i - 1];
  if (!a || !(a > 0) || [fi, si, sOld, fp, sp].some((x) => x === null || x === undefined || !Number.isFinite(x))) return null;
  const range = bar.h - bar.l;
  if (!(range > 0)) return null;

  const up = fi! > si! && si! > sOld! && bar.c > si!;
  const down = fi! < si! && si! < sOld! && bar.c < si!;
  if (!up && !down) return null;
  const side: Side = up ? "buy" : "sell";
  const dir = up ? 1 : -1;

  // Which average the pullback reached (signal bar or the one before), the deeper one first.
  const reached = (b: Bar, level: number) => (up ? b.l <= level + a * R.touchAtr : b.h >= level - a * R.touchAtr);
  let level: number | null = null;
  let name = "";
  if (reached(bar, si!) || reached(prev, sp!)) {
    level = si!;
    name = `${R.slow} SMA`;
  } else if (reached(bar, fi!) || reached(prev, fp!)) {
    level = fi!;
    name = `${R.fast} SMA`;
  }
  if (level === null) return null;

  // Rejection: closed back on the trend side, in the trend's direction, with a wick or a strong close.
  if (dir * (bar.c - level) <= 0) return null;
  if (dir * (bar.c - bar.o) <= 0) return null;
  const wick = up ? Math.min(bar.o, bar.c) - bar.l : bar.h - Math.max(bar.o, bar.c);
  const closePos = up ? (bar.c - bar.l) / range : (bar.h - bar.c) / range;
  if (wick / range < R.minWick && closePos < 1 - R.closeZone) return null;
  // Don't chase: the close is still near the average it held.
  if (dir * (bar.c - level) > a * R.maxExtAtr) return null;

  const extreme = up ? Math.min(bar.l, prev.l, level) : Math.max(bar.h, prev.h, level);
  const stopDistance = dir * (bar.c - extreme) + a * R.stopPadAtr;
  if (stopDistance < a * R.minStopAtr || stopDistance > a * R.maxStopAtr) return null;
  return {
    side,
    referencePrice: bar.c,
    stopDistance,
    targetDistance: stopDistance * rr,
    barTime: bar.t,
    reason: `Entry agent: ${up ? "uptrend" : "downtrend"} (20 SMA ${up ? "above" : "below"} 50 SMA, 50 SMA ${up ? "rising" : "falling"}), ${up ? "pullback to" : "rally into"} the ${name} rejected (${Math.round((wick / range) * 100)}% wick, close ${up ? "back above" : "back below"} it); stop past the pullback, target ${rr}R`,
  };
}

export function smaEntryEvaluator(rr: number = SMA_ENTRY.rr): { evaluate: (bars: Bar[]) => TradeIdea | null; warmup: number; window: number } {
  const warmup = SMA_ENTRY.slow + SMA_ENTRY.slopeBars + 3;
  return { evaluate: (b) => evaluateSmaEntry(b, rr), warmup, window: Math.max(200, warmup * 3) };
}
