// "Asia level reversal" playbook (Dec 14), built from the owner's own most frequent
// hand trade (manualStudy.ts, 90 days): buying gold at a key level in the Asia session
// against the 1H trend after a drop. 9 trades, 44% wins, +1.34 ATR average: few wins,
// but the winners are big. Shorts mirror it (selling a key level after a rally).
//
//   Hours     Asia session, 00:00–07:00 UTC (6 PM–1 AM CT)
//   Context   counter-trend: 1H EMA20 below EMA50 for a long (the move it fades)
//   Drop      the last 12 bars fell at least 1.5 ATR into the level (rallied, for a short)
//   Level     the bar's low tagged a key level (S/R zone, volume profile, 20/50 SMA) within 0.3 ATR
//   Trigger   the bar closed back up off it: bullish close in the upper half of its range,
//             at or above the prior bar's close
//   Stop      0.3 ATR below the bar's low (above its high for a short)
//   Target    3R: let the reversal run (break-even and trailing as every bot)
// Pure; levelReversal.test.ts.

import { keyLevels } from "./candles.js";
import { aggregate } from "./patterns.js";
import { atr, ema, type Bar, type Side, type TradeIdea } from "./strategy.js";

export const LEVEL_REVERSAL = {
  asiaFromUtc: 0,
  asiaToUtc: 7,
  dropBars: 12,
  minDropAtr: 1.5,
  levelAtr: 0.3,
  stopPadAtr: 0.3,
  rr: 3,
  minStopAtr: 0.5,
  maxStopAtr: 2.5,
} as const;

export function inAsia(t: number): boolean {
  const h = new Date(t).getUTCHours();
  return h >= LEVEL_REVERSAL.asiaFromUtc && h < LEVEL_REVERSAL.asiaToUtc;
}

/**
 * asiaOnly (default): the owner's original setup, Asia hours, fading the 1H trend.
 * anySession (owner, Dec 16: "reversals happen in all time frames"): any hour, either way:
 * a 1.5 ATR+ move into a key level that closes back off it, long after a drop, short after a rally.
 */
export function evaluateLevelReversal(bars: Bar[], opts: { anySession?: boolean } = {}): TradeIdea | null {
  if (bars.length < 200) return null;
  const i = bars.length - 1;
  const bar = bars[i]!;
  if (!opts.anySession && !inAsia(bar.t)) return null;
  const a = atr(bars, 14)[i];
  if (!a || !Number.isFinite(a) || a <= 0) return null;

  // 1H trend: the setup fades it.
  const h1 = aggregate(bars, 3_600_000);
  if (h1.length < 52) return null;
  const hc = h1.map((b) => b.c);
  const f = ema(hc, 20).at(-1)!;
  const s = ema(hc, 50).at(-1)!;
  if (!Number.isFinite(f) || !Number.isFinite(s) || f === s) return null;
  // The move into the level: down into it for a long, up into it for a short.
  const start = bars[i - LEVEL_REVERSAL.dropBars]!;
  const seg = bars.slice(i - LEVEL_REVERSAL.dropBars);
  const drop = start.c - Math.min(...seg.map((b) => b.l));
  const rally = Math.max(...seg.map((b) => b.h)) - start.c;
  // Asia: fade the 1H trend only. Any session: whichever move ran into the level, against the trend or not.
  const side: Side = opts.anySession ? (drop >= rally ? "buy" : "sell") : f < s ? "buy" : "sell";
  const dir = side === "buy" ? 1 : -1;
  const move = dir === 1 ? drop : rally;
  if (move < a * LEVEL_REVERSAL.minDropAtr) return null;

  // The bar tagged a key level...
  const tip = dir === 1 ? bar.l : bar.h;
  const levels = keyLevels(bars.slice(0, i), a);
  const level = levels.find((l) => Math.abs(l.price - tip) <= a * LEVEL_REVERSAL.levelAtr);
  if (!level) return null;

  // ...and closed back off it.
  const range = bar.h - bar.l;
  if (!(range > 0)) return null;
  const prev = bars[i - 1]!;
  const closedOff = dir === 1 ? bar.c > bar.o && bar.c >= bar.l + range * 0.5 && bar.c >= prev.c : bar.c < bar.o && bar.c <= bar.h - range * 0.5 && bar.c <= prev.c;
  if (!closedOff) return null;

  const stopDistance = dir === 1 ? bar.c - (bar.l - a * LEVEL_REVERSAL.stopPadAtr) : bar.h + a * LEVEL_REVERSAL.stopPadAtr - bar.c;
  if (stopDistance < a * LEVEL_REVERSAL.minStopAtr || stopDistance > a * LEVEL_REVERSAL.maxStopAtr) return null;
  return {
    side,
    referencePrice: bar.c,
    stopDistance,
    targetDistance: stopDistance * LEVEL_REVERSAL.rr,
    barTime: bar.t,
    reason: `${opts.anySession ? "Key-level reversal" : "Asia level reversal (owner's setup)"}: ${(move / a).toFixed(1)} ATR ${dir === 1 ? "drop" : "rally"}${opts.anySession ? "" : " against the 1H trend"} into ${level.label} ${Number(level.price.toPrecision(6))}, bar closed back ${dir === 1 ? "up" : "down"} off it; stop past the bar, target ${LEVEL_REVERSAL.rr}R`,
  };
}

export const LEVEL_REVERSAL_EVALUATOR = { evaluate: (b: Bar[]) => evaluateLevelReversal(b), warmup: 200, window: 900 };
/** Any session, either direction (owner, Dec 16). */
export const KEY_REVERSAL_EVALUATOR = { evaluate: (b: Bar[]) => evaluateLevelReversal(b, { anySession: true }), warmup: 200, window: 900 };
