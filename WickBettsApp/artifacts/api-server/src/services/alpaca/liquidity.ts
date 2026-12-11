// Strike selection by liquidity. Pure (liquidity.test.ts). Probabilities come
// from the one model in targetProb.ts (tape, open interest, Greeks).
//
// A call aims at the next swing high / resistance above (where buy-stop
// liquidity rests: equal highs, the prior day's high, round numbers); a put
// at the next swing low / support below. The trade only goes in when that
// target is a high-probability reach before the lane's time stop, judged by
// how far the stock actually moves in that time (its recent 5-minute
// volatility), not by the Greeks. The strike is the nearest one between price
// and the target, so the option is in the money when the target trades. The
// last opposite swing (or the opening range edge) is the stop on the stock.

import { targetProbability, type Evidence } from "./targetProb.js";

export interface LBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v?: number;
}

export const LIQ = {
  /** Bars each side that make a fractal swing point. */
  swingSide: 2,
  /** Levels closer than this (% of price) are one liquidity pool. */
  clusterPct: 0.15,
  /** Minimum chance of the target trading before the time stop. */
  minProb: Number(process.env.OPTIONS_MIN_TARGET_PROB) > 0 ? Number(process.env.OPTIONS_MIN_TARGET_PROB) : 0.55,
  /** The target must be at least this far (% of price): enough move to pay for the option. */
  minDistPct: 0.15,
  /** 5m bars of volatility history. */
  volBars: 78,
} as const;

export interface Level {
  price: number;
  /** Swing points / references stacked here (equal highs = more resting liquidity). */
  touches: number;
  kinds: string[];
}

const DAY = 86_400_000;
const nyDay = (t: number) => new Date(t).toLocaleDateString("en-CA", { timeZone: "America/New_York" });

/** Fractal swing highs and lows (a bar higher/lower than `side` bars on each side). */
export function swingPoints(bars: LBar[], side: number = LIQ.swingSide): { highs: LBar[]; lows: LBar[] } {
  const highs: LBar[] = [];
  const lows: LBar[] = [];
  for (let i = side; i < bars.length - side; i++) {
    const b = bars[i]!;
    let hi = true;
    let lo = true;
    for (let k = 1; k <= side; k++) {
      if (bars[i - k]!.h >= b.h || bars[i + k]!.h > b.h) hi = false;
      if (bars[i - k]!.l <= b.l || bars[i + k]!.l < b.l) lo = false;
    }
    if (hi) highs.push(b);
    if (lo) lows.push(b);
  }
  return { highs, lows };
}

/** Round-number step for a share price (where resting orders bunch). */
export function roundStep(price: number): number {
  return price >= 1000 ? 25 : price >= 200 ? 5 : price >= 50 ? 1 : price >= 10 ? 0.5 : 0.25;
}

/**
 * Liquidity pools beyond price in the trade's direction, nearest first:
 * today's and recent sessions' swing highs (calls) / lows (puts), the prior
 * day's high / low, and the next two round numbers, clustered.
 */
export function liquidityLevels(history: LBar[], spot: number, side: "call" | "put"): Level[] {
  const up = side === "call";
  const raw: Array<{ price: number; kind: string }> = [];
  const recent = history.slice(-78 * 5);
  const sw = swingPoints(recent);
  for (const b of up ? sw.highs : sw.lows) raw.push({ price: up ? b.h : b.l, kind: "swing" });
  // Prior session's high / low.
  const last = history[history.length - 1];
  if (last) {
    const today = nyDay(last.t);
    const prev = history.filter((b) => nyDay(b.t) !== today && last.t - b.t < 5 * DAY);
    const prevDay = prev.length ? nyDay(prev[prev.length - 1]!.t) : null;
    const pd = prev.filter((b) => nyDay(b.t) === prevDay);
    if (pd.length) raw.push({ price: up ? Math.max(...pd.map((b) => b.h)) : Math.min(...pd.map((b) => b.l)), kind: up ? "prior-day high" : "prior-day low" });
    const td = history.filter((b) => nyDay(b.t) === today);
    if (td.length) raw.push({ price: up ? Math.max(...td.map((b) => b.h)) : Math.min(...td.map((b) => b.l)), kind: up ? "today's high" : "today's low" });
  }
  const step = roundStep(spot);
  const r1 = up ? Math.ceil(spot / step) * step : Math.floor(spot / step) * step;
  for (const k of [0, 1]) raw.push({ price: r1 + (up ? k : -k) * step, kind: "round number" });

  const beyond = raw.filter((x) => (up ? x.price > spot : x.price < spot)).sort((a, b) => Math.abs(a.price - spot) - Math.abs(b.price - spot));
  const out: Level[] = [];
  for (const x of beyond) {
    const near = out.find((l) => (Math.abs(l.price - x.price) / spot) * 100 <= LIQ.clusterPct);
    if (near) {
      near.touches++;
      if (!near.kinds.includes(x.kind)) near.kinds.push(x.kind);
      // A pool's level is its far edge (where the stops actually sit).
      near.price = up ? Math.max(near.price, x.price) : Math.min(near.price, x.price);
    } else out.push({ price: x.price, touches: 1, kinds: [x.kind] });
  }
  return out.sort((a, b) => Math.abs(a.price - spot) - Math.abs(b.price - spot));
}

/** Standard deviation of 5-minute log returns over the last `n` bars (same-day gaps skipped). */
export function vol5m(bars: LBar[], n: number = LIQ.volBars): number | null {
  const xs: number[] = [];
  const b = bars.slice(-(n + 1));
  for (let i = 1; i < b.length; i++) if (b[i]!.t - b[i - 1]!.t <= 600_000 && b[i - 1]!.c > 0) xs.push(Math.log(b[i]!.c / b[i - 1]!.c));
  if (xs.length < 12) return null;
  const m = xs.reduce((a, x) => a + x, 0) / xs.length;
  return Math.sqrt(xs.reduce((a, x) => a + (x - m) ** 2, 0) / (xs.length - 1));
}

const erf = (x: number) => {
  const t = 1 / (1 + 0.3275911 * Math.abs(x));
  const y = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);
  return x >= 0 ? y : -y;
};
const normCdf = (x: number) => 0.5 * (1 + erf(x / Math.SQRT2));

/** Chance price touches a level `distPct` away within `bars5` five-minute bars (driftless, reflection principle). */
export function touchProb(distPct: number, sigma5m: number, bars5: number): number {
  if (!(bars5 > 0) || !(sigma5m > 0)) return 0;
  const z = Math.abs(Math.log(1 + distPct / 100)) / (sigma5m * Math.sqrt(bars5));
  return Math.min(1, 2 * (1 - normCdf(z)));
}

export interface StrikePlan {
  side: "call" | "put";
  /** The liquidity pool aimed at (underlying price). */
  target: number;
  targetKinds: string[];
  /** P(target): the stock reaches the pool before the time stop (targetProb.ts). */
  prob: number;
  /** P(option take-profit) for the chosen strike, when its Greeks are known. */
  probOption: number | null;
  /** Expected value per trade, % of premium, when Greeks are known. */
  evPct: number | null;
  /** Stop on the underlying: the last opposite swing, or `fallbackStop`. */
  stop: number;
  /** Chosen strike. */
  strike: number;
  /** The probability model's working, for the trade log. */
  math: string;
  reason: string;
}

export interface StrikeCandidate {
  strike: number;
  ask: number;
  delta: number | null;
  gamma?: number | null;
  theta: number | null;
  iv: number | null;
}

/**
 * The high-probability target and the strike to buy for it, from one
 * probability model (targetProb.ts) fed by the tape (volume, order flow, the
 * signal candle), open interest and, per strike, the Greeks.
 *   1. Every liquidity pool beyond price gets P(target); pools under
 *      LIQ.minProb are out. Of the rest, the deepest pool (most touches), then
 *      the nearest.
 *   2. Strikes between price and that pool: with Greeks, the one with the
 *      best EV = P(TP)·TP% − (1−P(TP))·SL% (and EV must be > 0); without
 *      Greeks (backtests), the one nearest the pool.
 * Null (with why) when nothing passes.
 */
export function planStrike(x: {
  history: LBar[];
  spot: number;
  side: "call" | "put";
  /** Strikes available (affordable) on that side: numbers, or contracts with Greeks. */
  strikes: number[] | StrikeCandidate[];
  minutesLeft: number;
  fallbackStop?: number;
  evidence?: Evidence;
  /** Open interest by strike for this side and expiry. */
  oi?: Map<number, number>;
  tpPct?: number;
  slPct?: number;
}): StrikePlan | { skip: string } {
  const { history, spot, side } = x;
  const up = side === "call";
  const sigma = vol5m(history);
  if (sigma === null) return { skip: "not enough price history to judge the move" };
  const ev: Evidence = x.evidence ?? { flow: null, close: 0, rvol: null };
  const levels = liquidityLevels(history, spot, side).filter((l) => (Math.abs(l.price - spot) / spot) * 100 >= LIQ.minDistPct);
  const oiRank = oiRanker(x.oi);
  const scored = levels.slice(0, 4).map((l) => {
    const r = targetProbability({ spot, target: l.price, side, sigma5m: sigma, minutesLeft: x.minutesLeft, evidence: { ...ev, oiRank: oiRank(l.price) } });
    return { l, prob: r.pTarget, math: r.explain };
  });
  const ok = scored.filter((s) => s.prob >= LIQ.minProb);
  if (!ok.length) {
    const n = scored[0];
    return { skip: n ? `next ${up ? "resistance" : "support"} ${n.l.price.toFixed(2)} (${n.l.kinds.join(", ")}): ${n.math}, needs ${Math.round(LIQ.minProb * 100)}%` : `no swing ${up ? "high" : "low"} or level ${up ? "above" : "below"} far enough to pay` };
  }
  const best = ok.sort((a, b) => b.l.touches - a.l.touches || Math.abs(a.l.price - spot) - Math.abs(b.l.price - spot))[0]!;
  const target = best.l.price;
  const cands: StrikeCandidate[] = (x.strikes as Array<number | StrikeCandidate>).map((k) => (typeof k === "number" ? { strike: k, ask: 0, delta: null, theta: null, iv: null } : k));
  const between = cands.filter((c) => (up ? c.strike >= spot * 0.998 && c.strike < target : c.strike <= spot * 1.002 && c.strike > target));
  if (!between.length) return { skip: `no affordable strike between ${spot.toFixed(2)} and the target ${target.toFixed(2)}` };
  // With Greeks: best expected value. Without: nearest the target.
  let pick = between.sort((a, b) => Math.abs(a.strike - target) - Math.abs(b.strike - target))[0]!;
  let probOption: number | null = null;
  let evPct: number | null = null;
  let math = best.math;
  const withGreeks = between.filter((c) => c.delta !== null && c.ask > 0);
  if (withGreeks.length && x.tpPct && x.slPct) {
    const rated = withGreeks
      .map((c) => ({ c, r: targetProbability({ spot, target, side, sigma5m: sigma, minutesLeft: x.minutesLeft, evidence: { ...ev, oiRank: oiRank(target) }, option: { premium: c.ask, delta: c.delta, gamma: c.gamma ?? null, theta: c.theta, iv: c.iv }, tpPct: x.tpPct, slPct: x.slPct }) }))
      .filter((z) => z.r.evPct !== null)
      .sort((a, b) => b.r.evPct! - a.r.evPct!);
    const top = rated[0];
    if (top) {
      if (top.r.evPct! <= 0) return { skip: `target ${target.toFixed(2)} is likely (${Math.round(best.prob * 100)}%), but no strike pays: best ${top.c.strike} ${top.r.explain}` };
      pick = top.c;
      probOption = top.r.pOption;
      evPct = top.r.evPct;
      math = top.r.explain;
    }
  }
  // Stop: the nearest opposite swing beyond price (where the idea is wrong).
  const sw = swingPoints(history.slice(-78));
  const opp = up ? sw.lows.map((b) => b.l).filter((p) => p < spot) : sw.highs.map((b) => b.h).filter((p) => p > spot);
  const nearestOpp = opp.length ? opp.reduce((m, p) => (Math.abs(p - spot) < Math.abs(m - spot) ? p : m)) : undefined;
  const stop = nearestOpp ?? x.fallbackStop ?? (up ? spot * (1 - LIQ.minDistPct / 100) : spot * (1 + LIQ.minDistPct / 100));
  return {
    side,
    target,
    targetKinds: best.l.kinds,
    prob: best.prob,
    probOption,
    evPct,
    stop,
    strike: pick.strike,
    math,
    reason: `aiming at ${up ? "resistance" : "support"} ${target.toFixed(2)} (${best.l.kinds.join(" + ")}${best.l.touches > 1 ? `, ${best.l.touches} touches` : ""}); ${math}; strike ${pick.strike}; stop on the stock ${stop.toFixed(2)}`,
  };
}

/** OI percentile (0…1) of the strike nearest a price; null without OI. */
function oiRanker(oi?: Map<number, number>): (price: number) => number | null {
  if (!oi || !oi.size) return () => null;
  const vals = [...oi.values()].sort((a, b) => a - b);
  const keys = [...oi.keys()];
  return (price) => {
    const k = keys.reduce((m, s) => (Math.abs(s - price) < Math.abs(m - price) ? s : m));
    if (Math.abs(k - price) / price > 0.005) return 0;
    const v = oi.get(k)!;
    return vals.filter((x) => x <= v).length / vals.length;
  };
}
