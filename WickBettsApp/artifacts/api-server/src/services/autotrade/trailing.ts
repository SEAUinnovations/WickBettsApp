// Trailing stop, always on once a trade is in profit. Measured in R (the
// trade's initial risk = entry to original stop):
//   - from the first move into profit, the stop follows the best price at 1R
//   - at +1R it is never below entry + 0.1R (locked break-even plus costs)
//   - from +2R it tightens to 0.75R behind the best price
// Stops only move in the trade's favour, and only by at least 0.1R at a time
// so the broker isn't asked to change it every tick. Pure; used by the live
// runner and by the grading replay so both behave the same.

import type { Side } from "./strategy.js";

export const TRAIL = { distR: 1, lockAtR: 1, lockR: 0.1, tightenAtR: 2, tightDistR: 0.75, minStepR: 0.1 } as const;

/** New stop price, or null when the stop should stay where it is. */
export function trailStop(side: Side, entry: number, risk: number, best: number, currentStop: number): number | null {
  if (!(risk > 0)) return null;
  const dir = side === "buy" ? 1 : -1;
  const gainR = (dir * (best - entry)) / risk;
  if (gainR <= 0) return null;
  const dist = gainR >= TRAIL.tightenAtR ? TRAIL.tightDistR : TRAIL.distR;
  let stop = best - dir * dist * risk;
  if (gainR >= TRAIL.lockAtR) stop = dir === 1 ? Math.max(stop, entry + TRAIL.lockR * risk) : Math.min(stop, entry - TRAIL.lockR * risk);
  return dir * (stop - currentStop) >= TRAIL.minStepR * risk ? stop : null;
}
