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
export function trailStop(side: Side, entry: number, risk: number, best: number, currentStop: number, targetDistance?: number | null): number | null {
  if (!(risk > 0)) return null;
  const dir = side === "buy" ? 1 : -1;
  const gainR = (dir * (best - entry)) / risk;
  if (gainR <= 0) return null;
  const dist = gainR >= TRAIL.tightenAtR ? TRAIL.tightDistR : TRAIL.distR;
  let stop = best - dir * dist * risk;
  if (gainR >= TRAIL.lockAtR) stop = dir === 1 ? Math.max(stop, entry + TRAIL.lockR * risk) : Math.min(stop, entry - TRAIL.lockR * risk);
  // Break-even floor once 20% of the way to the target.
  if (dir * (best - breakevenTrigger(side, entry, risk, targetDistance)) >= 0) {
    const be = entry + dir * BREAKEVEN.bufferR * risk;
    stop = dir === 1 ? Math.max(stop, be) : Math.min(stop, be);
  }
  return dir * (stop - currentStop) >= TRAIL.minStepR * risk ? stop : null;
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
