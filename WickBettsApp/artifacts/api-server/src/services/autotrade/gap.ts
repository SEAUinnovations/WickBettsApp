// Opening gaps on the US indices (Dec 16: NAS100 gapped down at the New York open, then
// filled it and ran to the 200 EMA).
//
// The gap is the New York cash open (09:30 ET) against the prior session's 16:00 ET close.
// The CFDs trade overnight, so the "gap" is the overnight move the cash session opens on;
// the prior close is the level it tends to come back to.
//
// Two playbooks, graded by the pipeline like every other lane:
//
//   Gap fill    the opening drive fails: within the first 2 hours, a 5m candle closes back
//               through the 15-minute opening range toward the prior close (above its high
//               after a gap down, below its low after a gap up), while the gap is still open.
//               Stop past the session's extreme; target the prior close (the fill).
//               Needs 1.5R of room to the fill.
//   Gap & go    the gap holds and extends: a 5m candle closes beyond the opening range in
//               the gap's direction, the gap is less than half filled. Stop at the far side
//               of the opening range (its middle when the range is wide); target 2R.
//
// Gaps count only between 15% and 100% of the prior session's range: smaller is noise,
// bigger is news that rarely fills the same day.
//
// gapTag: what the gap says about any trade (a confluence the pipeline proves or not):
// true = the trade heads toward an open gap's fill, false = away from it, null = no open gap.
//
// Pure (no I/O); gap.test.ts.

import { sessionOpenAt } from "./orb.js";
import { atr, type Bar, type Side, type TradeIdea } from "./strategy.js";
import { INDEX_SYMBOLS } from "./symbols.js";

export const GAP = {
  rangeMinutes: 15,
  /** Gap fill entries only in the first 2 hours. */
  fillWindowMin: 120,
  /** Gap & go entries only in the first 90 minutes. */
  goWindowMin: 90,
  minGapOfRange: 0.15,
  maxGapOfRange: 1.0,
  minFillRR: 1.5,
  goRR: 2,
  /** Gap & go: the gap must be less than this much filled. */
  goMaxFilled: 0.5,
  /** A stop wider than this × ATR(14) uses the opening range's middle instead. */
  maxStopAtr: 3,
  /** Gap fill: the stop sits past the session extreme; skip when that is more than this × ATR(14) away. */
  maxFillStopAtr: 6,
  stopPadAtr: 0.1,
} as const;

const SESSION_MS = 390 * 60_000; // 09:30–16:00

export interface GapRead {
  open: number; // session open time (ms)
  openPrice: number;
  prevClose: number;
  dir: "up" | "down";
  size: number; // |open − prior close|
  ofRange: number; // size ÷ prior session range
  filled: boolean; // price has traded back to the prior close since the open
  filledPart: number; // 0–1, how much of the gap has been taken back at most
}

const tfOf = (bars: Bar[]): number => {
  const n = bars.length;
  return n >= 2 ? Math.max(60_000, bars[n - 1]!.t - bars[n - 2]!.t) : 300_000;
};

/** The New York gap as of the last bar, or null (not an index, outside the session, no data, no real gap). */
export function readGap(bars: Bar[], symbol: string): GapRead | null {
  if (!(INDEX_SYMBOLS as string[]).includes(symbol) || bars.length < 10) return null;
  const last = bars[bars.length - 1]!;
  const tf = tfOf(bars);
  const open = sessionOpenAt(symbol, last.t);
  if (open === null || last.t + tf > open + SESSION_MS || last.t < open) return null;
  const prevOpen = sessionOpenAt(symbol, open - 1);
  if (prevOpen === null) return null;
  const prevCloseT = prevOpen + SESSION_MS;
  const prevSession = bars.filter((b) => b.t >= prevOpen && b.t + tf <= prevCloseT);
  if (prevSession.length < Math.max(2, Math.floor(SESSION_MS / tf / 3))) return null;
  const openBar = bars.find((b) => b.t >= open);
  if (!openBar) return null;
  const prevClose = prevSession[prevSession.length - 1]!.c;
  const range = Math.max(...prevSession.map((b) => b.h)) - Math.min(...prevSession.map((b) => b.l));
  const size = Math.abs(openBar.o - prevClose);
  if (range <= 0 || size <= 0) return null;
  const ofRange = size / range;
  if (ofRange < GAP.minGapOfRange || ofRange > GAP.maxGapOfRange) return null;
  const dir = openBar.o > prevClose ? "up" : "down";
  const since = bars.filter((b) => b.t >= open);
  const back = dir === "up" ? openBar.o - Math.min(...since.map((b) => b.l)) : Math.max(...since.map((b) => b.h)) - openBar.o;
  const filledPart = Math.max(0, Math.min(1, back / size));
  return { open, openPrice: openBar.o, prevClose, dir, size, ofRange, filled: filledPart >= 1, filledPart };
}

/** Confluence: does this trade head toward an open gap's fill? null = no open gap now. */
export function gapTag(bars: Bar[], side: Side, symbol: string): boolean | null {
  const g = readGap(bars, symbol);
  if (!g || g.filled) return null;
  return g.dir === "down" ? side === "buy" : side === "sell";
}

function openingRange(bars: Bar[], open: number): { high: number; low: number } | null {
  const inRange = bars.filter((b) => b.t >= open && b.t < open + GAP.rangeMinutes * 60_000);
  if (inRange.length < 2) return null;
  return { high: Math.max(...inRange.map((b) => b.h)), low: Math.min(...inRange.map((b) => b.l)) };
}

/** Gap fill on the last closed 5m bar, or null. */
export function evaluateGapFill(bars: Bar[], symbol: string): TradeIdea | null {
  const n = bars.length;
  if (n < 30) return null;
  const last = bars[n - 1]!;
  const open = sessionOpenAt(symbol, last.t);
  if (open === null) return null;
  const rangeEnd = open + GAP.rangeMinutes * 60_000;
  if (last.t < rangeEnd || last.t >= open + GAP.fillWindowMin * 60_000) return null;
  const g = readGap(bars, symbol);
  if (!g || g.filled) return null;
  const or = openingRange(bars, open);
  if (!or) return null;
  const a = atr(bars, 14)[n - 1]!;
  if (!Number.isFinite(a) || a <= 0) return null;
  const buy = g.dir === "down"; // fade the gap back toward the prior close
  const level = buy ? or.high : or.low;
  const through = (b: Bar) => (buy ? b.c > level : b.c < level);
  // The last bar is the first close back through the opening range, and a real candle in that direction.
  const before = bars.filter((b) => b.t >= rangeEnd && b.t < last.t);
  if (before.some(through) || !through(last)) return null;
  if (buy ? last.c <= last.o : last.c >= last.o) return null;
  const since = bars.filter((b) => b.t >= open);
  const extreme = buy ? Math.min(...since.map((b) => b.l)) : Math.max(...since.map((b) => b.h));
  const stop = buy ? extreme - GAP.stopPadAtr * a : extreme + GAP.stopPadAtr * a;
  const stopDistance = Math.abs(last.c - stop);
  const targetDistance = buy ? g.prevClose - last.c : last.c - g.prevClose;
  if (stopDistance <= 0 || stopDistance > GAP.maxFillStopAtr * a || targetDistance < GAP.minFillRR * stopDistance) return null;
  return {
    side: buy ? "buy" : "sell",
    referencePrice: last.c,
    stopDistance,
    targetDistance,
    barTime: last.t,
    reason: `Gap ${g.dir} of ${g.size.toFixed(2)} (${Math.round(g.ofRange * 100)}% of the prior session's range) is failing: price closed back ${buy ? "above" : "below"} the opening range ${buy ? "high" : "low"} ${level}; target the gap fill at the prior close ${g.prevClose}`,
  };
}

/** Gap & go on the last closed 5m bar, or null. */
export function evaluateGapGo(bars: Bar[], symbol: string): TradeIdea | null {
  const n = bars.length;
  if (n < 30) return null;
  const last = bars[n - 1]!;
  const open = sessionOpenAt(symbol, last.t);
  if (open === null) return null;
  const rangeEnd = open + GAP.rangeMinutes * 60_000;
  if (last.t < rangeEnd || last.t >= open + GAP.goWindowMin * 60_000) return null;
  const g = readGap(bars, symbol);
  if (!g || g.filledPart >= GAP.goMaxFilled) return null;
  const or = openingRange(bars, open);
  if (!or) return null;
  const a = atr(bars, 14)[n - 1]!;
  if (!Number.isFinite(a) || a <= 0) return null;
  const buy = g.dir === "up"; // go with the gap
  const level = buy ? or.high : or.low;
  const beyond = (b: Bar) => (buy ? b.c > level : b.c < level);
  const before = bars.filter((b) => b.t >= rangeEnd && b.t < last.t);
  if (before.some(beyond) || !beyond(last)) return null;
  if (buy ? last.c <= last.o : last.c >= last.o) return null;
  let stop = buy ? or.low - GAP.stopPadAtr * a : or.high + GAP.stopPadAtr * a;
  if (Math.abs(last.c - stop) > GAP.maxStopAtr * a) stop = (or.high + or.low) / 2;
  const stopDistance = Math.abs(last.c - stop);
  if (stopDistance <= 0 || (buy ? stop >= last.c : stop <= last.c)) return null;
  return {
    side: buy ? "buy" : "sell",
    referencePrice: last.c,
    stopDistance,
    targetDistance: GAP.goRR * stopDistance,
    barTime: last.t,
    reason: `Gap ${g.dir} of ${g.size.toFixed(2)} (${Math.round(g.ofRange * 100)}% of the prior session's range) is holding (${Math.round(g.filledPart * 100)}% filled): price broke the opening range ${buy ? "high" : "low"} ${level} in the gap's direction`,
  };
}

// About 3 days of 5m bars: reaches the prior session's close over a weekend.
export const gapFillEvaluator = (symbol: string) => ({ evaluate: (b: Bar[]) => evaluateGapFill(b, symbol), warmup: 300, window: 900 });
export const gapGoEvaluator = (symbol: string) => ({ evaluate: (b: Bar[]) => evaluateGapGo(b, symbol), warmup: 300, window: 900 });
