// Trailing stop, always on once a trade is in profit (plus the break-even rule below). Measured in R (the
// trade's initial risk = entry to original stop):
//   - from the first move into profit, the stop follows the best price at 1R
//   - at +1R it is never below entry + 0.1R (locked break-even plus costs)
//   - from +2R it tightens to 0.75R behind the best price
// Stops only move in the trade's favour, and only by at least 0.1R at a time
// so the broker isn't asked to change it every tick. Pure; used by the live
// runner and by the grading replay so both behave the same.

import type { Side } from "./strategy.js";

export const TRAIL = { distR: 1, lockAtR: 1, lockR: 0.1, tightenAtR: 2, tightDistR: 0.75, minStepR: 0.1 } as const;

/**
 * Trail settings (TRAIL by default; small account mode passes a tighter set, smallAccount.ts).
 * breakevenAtR: also arm the break-even floor at this gain in R, if sooner than 20% of the target.
 */
export interface TrailParams {
  distR: number;
  lockAtR: number;
  lockR: number;
  tightenAtR: number;
  tightDistR: number;
  minStepR: number;
  breakevenAtR?: number;
  /** Leave out the 20%-of-target break-even rule (the trail study). */
  noEarlyBreakeven?: boolean;
}

/**
 * The trail study's alternative (pipeline.ts altR; measured in backtests only, no bot trades it):
 * the stop stays put until +1R, then follows 1R behind like TRAIL.
 */
export const LATE_TRAIL: TrailParams = { ...TRAIL, noEarlyBreakeven: true };

/**
 * Break-even rule (Dec 2026, every bot): once a trade has covered this share
 * of the way to its target, the stop goes to at least entry + a small buffer,
 * so a trade that was in profit can't turn into a loss. The trail above can
 * still move it higher. Without a target, 20% of 2R (0.4R) is used.
 */
export const BREAKEVEN = { atTargetPct: 20, bufferR: 0.05, defaultTargetR: 2 } as const;

/** Price at which the break-even rule arms (for previews). */
export function breakevenTrigger(side: Side, entry: number, risk: number, targetDistance?: number | null): number {
  const dir = side === "buy" ? 1 : -1;
  const tgt = targetDistance && targetDistance > 0 ? targetDistance : BREAKEVEN.defaultTargetR * risk;
  return entry + dir * tgt * (BREAKEVEN.atTargetPct / 100);
}

/**
 * New stop price, or null when the stop should stay where it is.
 * targetDistance: entry → target distance; arms the break-even rule at 20% of it.
 */
export function trailStop(side: Side, entry: number, risk: number, best: number, currentStop: number, targetDistance?: number | null, params: TrailParams = TRAIL): number | null {
  if (!(risk > 0)) return null;
  const T = params;
  const dir = side === "buy" ? 1 : -1;
  const gainR = (dir * (best - entry)) / risk;
  if (gainR <= 0 || (T.noEarlyBreakeven && gainR < T.lockAtR)) return null;
  const dist = gainR >= T.tightenAtR ? T.tightDistR : T.distR;
  let stop = best - dir * dist * risk;
  if (gainR >= T.lockAtR) stop = dir === 1 ? Math.max(stop, entry + T.lockR * risk) : Math.min(stop, entry - T.lockR * risk);
  // Break-even floor once 20% of the way to the target (or at breakevenAtR, whichever comes first).
  const beEarly = T.breakevenAtR !== undefined && gainR >= T.breakevenAtR;
  if (beEarly || (!T.noEarlyBreakeven && dir * (best - breakevenTrigger(side, entry, risk, targetDistance)) >= 0)) {
    const be = entry + dir * BREAKEVEN.bufferR * risk;
    stop = dir === 1 ? Math.max(stop, be) : Math.min(stop, be);
  }
  return dir * (stop - currentStop) >= T.minStepR * risk ? stop : null;
}

/**
 * Options only (Dec 2026): the stop doesn't trail, and doesn't move to break
 * even, until the contract's best price is at least this % above entry.
 * Option premiums swing hard, so a trail armed on a small gain gets shaken out
 * of trades that go on to work. OPTIONS_TRAIL_START_PCT overrides it (25–30 suggested).
 */
export const OPTION_TRAIL = {
  startPct: Number(process.env.OPTIONS_TRAIL_START_PCT) > 0 ? Number(process.env.OPTIONS_TRAIL_START_PCT) : 25,
} as const;

/** trailStop for a long option position: nothing moves until it's up OPTION_TRAIL.startPct. */
export function optionTrailStop(entry: number, risk: number, best: number, currentStop: number, targetDistance?: number | null): number | null {
  if (!(entry > 0) || ((best - entry) / entry) * 100 < OPTION_TRAIL.startPct) return null;
  return trailStop("buy", entry, risk, best, currentStop, targetDistance);
}

/** Is the price at or through the stop? (the bot's own check, independent of the broker). */
export function stopBreached(side: Side, price: number, stop: number): boolean {
  if (!(price > 0) || !Number.isFinite(stop)) return false;
  return side === "buy" ? price <= stop : price >= stop;
}

/**
 * Stop for a position the bot can't match to one of its own orders (opened by
 * hand, or its order record is missing): this % from the entry, so no position
 * is ever left without one. AUTOTRADE_EMERGENCY_STOP_PCT overrides it.
 */
export function emergencyStop(side: Side, entry: number): number {
  const pct = Number(process.env.AUTOTRADE_EMERGENCY_STOP_PCT) > 0 ? Number(process.env.AUTOTRADE_EMERGENCY_STOP_PCT) : 1;
  return side === "buy" ? entry * (1 - pct / 100) : entry * (1 + pct / 100);
}

/**
 * Engulfing-candle trail (aggressive accounts, Dec 2026): when the last closed 1H
 * candle engulfs the one before it in the trade's direction (for a long, a green
 * body that covers the prior candle's whole body; a short is the mirror), the stop
 * goes just past that candle's wick (its low for a long, its high for a short), so
 * every strong hourly push locks in what it gained. Only candles that closed after
 * the trade opened count. Only tightens, never closer than ENGULF_TRAIL.minRoomR to
 * the current price, and by at least TRAIL.minStepR. Pure.
 */
export const ENGULF_TRAIL = { tfMs: 3_600_000, bufferR: 0.05, minRoomR: 0.1 } as const;

export interface Candle {
  /** Open time (ms). */
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

/** Does `cur` engulf `prev` in the trade's direction? (body over body, the candle's colour with the trade) */
export function engulfsFor(side: Side, prev: Candle, cur: Candle): boolean {
  const pTop = Math.max(prev.o, prev.c);
  const pBot = Math.min(prev.o, prev.c);
  if (side === "buy") return cur.c > cur.o && cur.c >= pTop && cur.o <= pBot && cur.c - cur.o > pTop - pBot;
  return cur.c < cur.o && cur.c <= pBot && cur.o >= pTop && cur.o - cur.c > pTop - pBot;
}

/**
 * New stop from the last closed 1H candle, or null. bars: closed 1H candles, oldest first.
 * openedAt: when the trade opened (ms); price: where the position would close now.
 */
export function engulfTrailStop(side: Side, bars: Candle[], openedAt: number, risk: number, currentStop: number, price: number): number | null {
  if (!(risk > 0) || bars.length < 2 || !(price > 0)) return null;
  const cur = bars[bars.length - 1]!;
  const prev = bars[bars.length - 2]!;
  if (cur.t + ENGULF_TRAIL.tfMs <= openedAt) return null; // closed before the trade: not this trade's candle
  if (!engulfsFor(side, prev, cur)) return null;
  const dir = side === "buy" ? 1 : -1;
  const stop = side === "buy" ? cur.l - ENGULF_TRAIL.bufferR * risk : cur.h + ENGULF_TRAIL.bufferR * risk;
  // Leave room to the current price, or the move would close the trade on the spot.
  if (dir * (price - stop) < ENGULF_TRAIL.minRoomR * risk) return null;
  return dir * (stop - currentStop) >= TRAIL.minStepR * risk ? stop : null;
}
