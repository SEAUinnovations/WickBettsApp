// Scalp playbook (Dec 14): 5m trend-pullback scalp, active-session only.
//
//   Trend     EMA20 above EMA50 (long) and EMA20 rising over the last 3 bars; price above EMA20
//   Pullback  one of the last 3 bars dipped to EMA20 (within 0.1 ATR) and closed above EMA50
//   Trigger   a strong bar (close past the prior bar's high, body ≥ 40% of its range)
//             with volume at least its 20-bar average when volume is known
//   Stop      just past the last two bars (the trigger and the bar before it), 0.1 ATR beyond;
//             only 0.3–1.5 ATR wide
//   Target    1.2 × the stop (quick, high hit-rate exits); break-even and trailing as every bot
//   Hours     the market's busiest window (UTC): FX and metals 07:00–11:00 and 13:00–16:00,
//             indexes 13:30–17:00, crypto 13:00–21:00
// Shorts mirror longs. Pure (scalp.test.ts); the spread guards still decide live.

import { atr, ema, type Bar, type Side, type TradeIdea } from "./strategy.js";
import { canonicalSymbol, SYMBOL_SPECS, type CanonSymbol } from "./symbols.js";

export const SCALP = {
  fast: 20,
  slow: 50,
  atrPeriod: 14,
  pullbackBars: 3,
  touchAtr: 0.1,
  stopPadAtr: 0.1,
  minStopAtr: 0.3,
  maxStopAtr: 1.5,
  minBody: 0.4,
  rr: 1.2,
  volAvgBars: 20,
} as const;

/** UTC minute windows [from, to) when this market is busy enough to scalp. */
export function scalpWindows(symbol: string): Array<[number, number]> | null {
  const sym = canonicalSymbol(symbol) as CanonSymbol | null;
  if (!sym) return null;
  const cls = SYMBOL_SPECS[sym].assetClass;
  const h = (x: number) => x * 60;
  if (cls === "index") return [[h(13.5), h(17)]];
  if (cls === "crypto") return [[h(13), h(21)]];
  return [
    [h(7), h(11)],
    [h(13), h(16)],
  ];
}

export function inScalpHours(symbol: string, t: number): boolean {
  const w = scalpWindows(symbol);
  if (!w) return true;
  const d = new Date(t);
  const m = d.getUTCHours() * 60 + d.getUTCMinutes();
  return w.some(([a, b]) => m >= a && m < b);
}

export function evaluateScalp(bars: Bar[], symbol = ""): TradeIdea | null {
  const need = SCALP.slow + SCALP.pullbackBars + 5;
  if (bars.length < need) return null;
  const i = bars.length - 1;
  const bar = bars[i]!;
  if (!inScalpHours(symbol, bar.t)) return null;
  const closes = bars.map((b) => b.c);
  const f = ema(closes, SCALP.fast);
  const s = ema(closes, SCALP.slow);
  const a = atr(bars, SCALP.atrPeriod)[i];
  if (!a || !Number.isFinite(a) || a <= 0 || ![f[i], s[i], f[i - 3]].every(Number.isFinite)) return null;

  const prev = bars[i - 1]!;
  const range = bar.h - bar.l;
  if (!(range > 0) || Math.abs(bar.c - bar.o) / range < SCALP.minBody) return null;

  // Volume, when the feed has it: the trigger bar needs at least average participation.
  const vols = bars.slice(-SCALP.volAvgBars - 1, -1).map((b) => (b as Bar & { v?: number }).v);
  const v = (bar as Bar & { v?: number }).v;
  if (v !== undefined && vols.every((x) => x !== undefined)) {
    const avg = (vols as number[]).reduce((x, y) => x + y, 0) / vols.length;
    if (avg > 0 && v < avg) return null;
  }

  const look = Array.from({ length: SCALP.pullbackBars }, (_, k) => i - 1 - k);
  let side: Side | null = null;
  let extreme = 0;
  if (f[i]! > s[i]! && f[i]! > f[i - 3]! && bar.c > f[i]! && bar.c > bar.o && bar.c > prev.h) {
    const touched = look.some((k) => bars[k]!.l <= f[k]! + a * SCALP.touchAtr && bars[k]!.c > s[k]!);
    if (touched) {
      side = "buy";
      extreme = Math.min(prev.l, bar.l);
    }
  } else if (f[i]! < s[i]! && f[i]! < f[i - 3]! && bar.c < f[i]! && bar.c < bar.o && bar.c < prev.l) {
    const touched = look.some((k) => bars[k]!.h >= f[k]! - a * SCALP.touchAtr && bars[k]!.c < s[k]!);
    if (touched) {
      side = "sell";
      extreme = Math.max(prev.h, bar.h);
    }
  }
  if (!side) return null;

  const stopDistance = side === "buy" ? bar.c - extreme + a * SCALP.stopPadAtr : extreme - bar.c + a * SCALP.stopPadAtr;
  if (stopDistance < a * SCALP.minStopAtr || stopDistance > a * SCALP.maxStopAtr) return null;
  return {
    side,
    referencePrice: bar.c,
    stopDistance,
    targetDistance: stopDistance * SCALP.rr,
    barTime: bar.t,
    reason: `Scalp: ${side === "buy" ? "uptrend" : "downtrend"} (EMA${SCALP.fast} ${side === "buy" ? "above" : "below"} EMA${SCALP.slow}), pullback to EMA${SCALP.fast}, momentum bar ${side === "buy" ? "closed above" : "closed below"} the prior bar; stop past the pullback, target ${SCALP.rr}R`,
  };
}

export function scalpEvaluator(symbol: string): { evaluate: (bars: Bar[]) => TradeIdea | null; warmup: number; window: number } {
  return { evaluate: (b) => evaluateScalp(b, symbol), warmup: SCALP.slow + SCALP.pullbackBars + 5, window: 250 };
}
