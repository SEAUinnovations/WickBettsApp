// Take-profit projection for a 0DTE contract: what the option is worth at
// each time until the lane's time stop if the underlying holds still (theta),
// what underlying price it needs at each time to be at the target, and the
// chance the underlying gets there in time. Used for the projection widget and
// as a learnable entry filter (a lane can require a minimum chance).
// Pure. Tested in projection.test.ts.

import { impliedVol, cdf } from "../robinhood/greeks.js";
import { TRADING_MIN_PER_YEAR, zeroDtePrice } from "../robinhood/zeroDte.js";

const CLOSE_MIN = 16 * 60;

export interface ProjectionInput {
  type: "call" | "put";
  strike: number;
  spot: number;
  /** Option price now (mid), to imply volatility. */
  price: number;
  entry: number;
  nowMin: number;
  timeStopMin: number;
  tpPct: number;
  slPct: number;
  /** Current (trailing) stop, if any. */
  stop?: number | null;
}

export interface Projection {
  iv: number;
  target: number;
  stop: number;
  points: Array<{ min: number; flat: number; spotForTarget: number | null }>;
  /** Underlying needed by the time stop to be at the target. */
  spotForTargetAtStop: number | null;
  /** Chance (0–1) the underlying touches that level before the time stop. */
  reachProb: number;
  flatAtTimeStop: number;
}

const yearsLeft = (min: number) => Math.max(0.5, CLOSE_MIN - min) / TRADING_MIN_PER_YEAR;

/** Underlying price at which the option is worth `value` at time `min` (bisection). */
export function spotForValue(type: "call" | "put", value: number, strike: number, min: number, iv: number): number | null {
  const f = (s: number) => zeroDtePrice(type, s, strike, CLOSE_MIN - min, iv) - value;
  let lo = strike * 0.7;
  let hi = strike * 1.3;
  if (f(lo) * f(hi) > 0) return null;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (f(lo) * f(mid) <= 0) hi = mid;
    else lo = mid;
  }
  return (lo + hi) / 2;
}

/** Chance of touching `level` within `years` at volatility iv (driftless reflection rule). */
export function touchProb(spot: number, level: number, iv: number, years: number): number {
  if (!(spot > 0 && level > 0 && iv > 0 && years > 0)) return 0;
  const z = Math.abs(Math.log(level / spot)) / (iv * Math.sqrt(years));
  return Math.max(0, Math.min(1, 2 * (1 - cdf(z))));
}

export function projectTakeProfit(x: ProjectionInput): Projection {
  const iv = impliedVol(x.type, x.price, x.spot, x.strike, yearsLeft(x.nowMin)) ?? 0.2;
  const target = x.entry * (1 + x.tpPct / 100);
  const stop = x.stop ?? x.entry * (1 - x.slPct / 100);
  const points: Projection["points"] = [];
  for (let m = x.nowMin; m <= x.timeStopMin; m += 5) {
    points.push({ min: m, flat: zeroDtePrice(x.type, x.spot, x.strike, CLOSE_MIN - m, iv), spotForTarget: spotForValue(x.type, target, x.strike, m, iv) });
  }
  const atStop = spotForValue(x.type, target, x.strike, x.timeStopMin, iv);
  const horizon = Math.max(0, x.timeStopMin - x.nowMin) / TRADING_MIN_PER_YEAR;
  return {
    iv,
    target,
    stop,
    points,
    spotForTargetAtStop: atStop,
    reachProb: atStop === null ? 0 : touchProb(x.spot, atStop, iv, horizon),
    flatAtTimeStop: zeroDtePrice(x.type, x.spot, x.strike, CLOSE_MIN - x.timeStopMin, iv),
  };
}
