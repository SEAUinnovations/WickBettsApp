// 20 / 50 / 100 SMA bounces and rejections (owner, Dec 17 2026). The longer the average,
// the more it matters when it holds, so the longer the trade is held and the bigger the target:
//
//   playbook            average                     bars it trades on   target
//   sma20_bounce_15m    20 SMA on the 15m chart     15m                 2R
//   sma50_bounce_1h     50 SMA on the 1H chart      1H                  3R
//   sma100_bounce_4h    100 SMA on the 4H chart     1H (4H built from   4R
//                       ("last line of defense")    them, so grading
//                                                   uses the 1H history)
//
//   Side       long when price has mostly held above the average (≥ heldShare of the last
//              heldBars closes of that chart) and the average isn't falling hard; short is
//              the mirror (a rejection from below).
//   Touch      the signal bar's low (long) reached the average, within touchAtr × ATR, or
//              pierced it.
//   Rejection  the bar closed back on the held side, in the trade's direction, with a wick of at
//              least minWick of its range on the average's side, or a close in the top
//              closeZone of its range; at most maxExtAtr × ATR from the average (not chased).
//   Stop       past the bar's extreme and the average, stopPadAtr × ATR beyond;
//              minStopAtr–maxStopAtr × ATR wide (ATR of the bars it trades on).
// Pure (smaBounce.test.ts).

import { atr, type Bar, type Side, type TradeIdea } from "./strategy.js";

export interface SmaBounceSpec {
  period: number;
  /** Bars of the trading timeframe per bar of the average's chart (4 = 4H built from 1H). */
  group: number;
  rr: number;
  label: string;
}

export const SMA_BOUNCE_SPECS: Record<"sma20_bounce_15m" | "sma50_bounce_1h" | "sma100_bounce_4h", SmaBounceSpec> = {
  sma20_bounce_15m: { period: 20, group: 1, rr: 2, label: "20 SMA (15m)" },
  sma50_bounce_1h: { period: 50, group: 1, rr: 3, label: "50 SMA (1H)" },
  sma100_bounce_4h: { period: 100, group: 4, rr: 4, label: "100 SMA (4H), the last line of defense" },
};

export const SMA_BOUNCE = {
  version: 1,
  heldBars: 30,
  heldShare: 0.7,
  slopeBars: 10,
  /** The average may slope against the side by at most this × ATR of its chart over slopeBars. */
  maxAdverseSlopeAtr: 0.5,
  atrPeriod: 14,
  touchAtr: 0.15,
  minWick: 0.35,
  closeZone: 0.4,
  maxExtAtr: 1.0,
  stopPadAtr: 0.25,
  minStopAtr: 0.4,
  maxStopAtr: 2.5,
} as const;

/** Groups bars into `group`-bar bars aligned to the clock (4 × 1H → 4H at 00/04/08… UTC). Complete groups only. */
export function groupBars(bars: Bar[], group: number, tfMs: number): Bar[] {
  if (group <= 1) return bars;
  const span = tfMs * group;
  const out: Bar[] = [];
  let cur: Bar | null = null;
  let n = 0;
  for (const b of bars) {
    const start = Math.floor(b.t / span) * span;
    if (!cur || cur.t !== start) {
      if (cur && n === group) out.push(cur);
      cur = { t: start, o: b.o, h: b.h, l: b.l, c: b.c };
      n = 1;
    } else {
      cur.h = Math.max(cur.h, b.h);
      cur.l = Math.min(cur.l, b.l);
      cur.c = b.c;
      n++;
    }
  }
  if (cur && n === group) out.push(cur);
  return out;
}

const smaAt = (xs: number[], end: number, n: number) => {
  if (end + 1 < n) return null;
  let s = 0;
  for (let i = end - n + 1; i <= end; i++) s += xs[i]!;
  return s / n;
};

export function evaluateSmaBounce(bars: Bar[], spec: SmaBounceSpec, tfMs: number): TradeIdea | null {
  const R = SMA_BOUNCE;
  if (bars.length < 30) return null;
  const i = bars.length - 1;
  const bar = bars[i]!;
  // The average's chart: complete groups that closed before the signal bar's group.
  const span = tfMs * spec.group;
  const chart = groupBars(bars.slice(0, i + 1), spec.group, tfMs).filter((g) => g.t + span <= bar.t + tfMs);
  const closes = chart.map((g) => g.c);
  const last = closes.length - 1;
  if (last + 1 < spec.period + R.slopeBars + 1 || last + 1 < R.heldBars) return null;
  const level = smaAt(closes, last, spec.period);
  const levelOld = smaAt(closes, last - R.slopeBars, spec.period);
  const a = atr(bars, R.atrPeriod)[i];
  const chartAtr = atr(chart, R.atrPeriod)[last];
  if (level === null || levelOld === null || !a || !(a > 0) || !chartAtr || !(chartAtr > 0)) return null;
  const range = bar.h - bar.l;
  if (!(range > 0)) return null;

  // Which side has held: most of the chart's recent closes on one side of the average.
  let above = 0;
  for (let k = last - R.heldBars + 1; k <= last; k++) {
    const lv = smaAt(closes, k, spec.period);
    if (lv !== null && closes[k]! > lv) above++;
  }
  const share = above / R.heldBars;
  const slope = level - levelOld;
  let side: Side | null = null;
  if (share >= R.heldShare && slope > -R.maxAdverseSlopeAtr * chartAtr) side = "buy";
  else if (1 - share >= R.heldShare && slope < R.maxAdverseSlopeAtr * chartAtr) side = "sell";
  if (!side) return null;
  const dir = side === "buy" ? 1 : -1;

  // Touch, then rejection back to the held side.
  const touched = side === "buy" ? bar.l <= level + a * R.touchAtr : bar.h >= level - a * R.touchAtr;
  if (!touched) return null;
  if (dir * (bar.c - level) <= 0 || dir * (bar.c - bar.o) <= 0) return null;
  const wick = side === "buy" ? Math.min(bar.o, bar.c) - bar.l : bar.h - Math.max(bar.o, bar.c);
  const closePos = side === "buy" ? (bar.c - bar.l) / range : (bar.h - bar.c) / range;
  if (wick / range < R.minWick && closePos < 1 - R.closeZone) return null;
  if (dir * (bar.c - level) > a * R.maxExtAtr) return null;

  const extreme = side === "buy" ? Math.min(bar.l, level) : Math.max(bar.h, level);
  const stopDistance = dir * (bar.c - extreme) + a * R.stopPadAtr;
  if (stopDistance < a * R.minStopAtr || stopDistance > a * R.maxStopAtr) return null;
  return {
    side,
    referencePrice: bar.c,
    stopDistance,
    targetDistance: stopDistance * spec.rr,
    barTime: bar.t,
    reason: `SMA ${side === "buy" ? "bounce" : "rejection"}: price held ${side === "buy" ? "above" : "below"} the ${spec.label} (${Math.round((side === "buy" ? share : 1 - share) * 100)}% of the last ${R.heldBars} closes), tagged it and closed back ${side === "buy" ? "above" : "below"} with a ${Math.round((wick / range) * 100)}% wick; stop past it, target ${spec.rr}R (longer average, longer hold)`,
  };
}

export function smaBounceEvaluator(spec: SmaBounceSpec, tfMs: number): { evaluate: (bars: Bar[]) => TradeIdea | null; warmup: number; window: number } {
  const need = (spec.period + SMA_BOUNCE.slopeBars + SMA_BOUNCE.heldBars + 5) * spec.group;
  return { evaluate: (b) => evaluateSmaBounce(b, spec, tfMs), warmup: need, window: need + 50 };
}
