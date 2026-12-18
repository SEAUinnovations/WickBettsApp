// Guide pages 1 and 3 ("How to Find an Edge in the Options Market"): an option price is a
// statement about probability. Quote every strike of one expiry and the market has drawn a
// whole distribution (Breeden & Litzenberger, 1978: the curvature of call prices across
// strikes is the risk-neutral density). The edge is the payoff weighted by the difference
// between your density p and the market's q, summed over every outcome:
//
//     Edge = e^(−rT) ∫ Π(S) [p(S) − q(S)] dS
//
// Caution from the guide: q is a pricing density, not a forecast. It blends what traders
// expect with what they will pay to avoid bad outcomes (the volatility premium, page 2).
// Pure: no I/O. Tested in marketImplied.test.ts.

import { normCdf } from "./optionsMath.js";

/** Guide page 1: a butterfly (long K−w, short 2×K, long K+w) prices the chance of finishing near K: cost / w. */
export function butterflyProb(cLow: number, cMid: number, cHigh: number, width: number): number {
  return width > 0 ? (cLow - 2 * cMid + cHigh) / width : 0;
}

/** Guide page 3: Edge = Σ payoff × (p − q), with each side's value for the record. */
export function edgeIntegral(points: Array<{ payoff: number; p: number; q: number }>): { edge: number; model: number; market: number } {
  let model = 0;
  let market = 0;
  for (const x of points) {
    model += x.payoff * x.p;
    market += x.payoff * x.q;
  }
  return { edge: model - market, model, market };
}

export interface ImpliedCurve {
  /** Strikes and the market's chance of finishing ABOVE each (non-increasing). */
  strikes: number[];
  above: number[];
}

/**
 * The market's survival curve P(S_T > K) from one side of a chain (mids, two-sided quotes only):
 * calls: −dC/dK; puts: 1 − dP/dK. Central differences, clamped to [0, 1] and made
 * non-increasing (quotes are noisy; a density can't be negative). Null with under 4 strikes.
 */
export function impliedCurve(quotes: Array<{ strike: number; bid: number; ask: number; mid: number }>, side: "call" | "put"): ImpliedCurve | null {
  const q = quotes.filter((x) => x.bid > 0 && x.ask > 0 && x.mid > 0).sort((a, b) => a.strike - b.strike);
  if (q.length < 4) return null;
  const strikes: number[] = [];
  const above: number[] = [];
  for (let i = 1; i < q.length - 1; i++) {
    const slope = (q[i + 1]!.mid - q[i - 1]!.mid) / (q[i + 1]!.strike - q[i - 1]!.strike);
    const s = side === "call" ? -slope : 1 - slope;
    strikes.push(q[i]!.strike);
    above.push(Math.max(0, Math.min(1, s)));
  }
  for (let i = 1; i < above.length; i++) above[i] = Math.min(above[i]!, above[i - 1]!);
  return { strikes, above };
}

/** The market's chance of finishing above a level, interpolated on the curve (flat beyond its ends). */
export function impliedAbove(c: ImpliedCurve, level: number): number {
  const { strikes: k, above: s } = c;
  if (level <= k[0]!) return s[0]!;
  if (level >= k[k.length - 1]!) return s[s.length - 1]!;
  const i = k.findIndex((x) => x >= level);
  const w = (level - k[i - 1]!) / (k[i]! - k[i - 1]!);
  return s[i - 1]! + w * (s[i]! - s[i - 1]!);
}

/** Lognormal chance of finishing above K: N(d2) with drift mu and volatility sigma (annual), T in years. */
export function modelAbove(spot: number, k: number, sigma: number, years: number, mu = 0): number {
  if (!(sigma > 0) || !(years > 0)) return spot > k ? 1 : 0;
  const d2 = (Math.log(spot / k) + (mu - 0.5 * sigma * sigma) * years) / (sigma * Math.sqrt(years));
  return normCdf(d2);
}

export interface DistributionEdge {
  /** Per share: model value − market value of the contract's payoff at expiry. */
  edge: number;
  /** Payoff at expiry weighted by the model's distribution, and by the market's. */
  model: number;
  market: number;
  /** The market's and the model's chance of finishing beyond the target (null without one). */
  qTarget: number | null;
  pTarget: number | null;
  /** model / ask: under 1 means the price assumes more than the model does. */
  valueRatio: number | null;
  note: string;
}

/**
 * The contract's edge across the whole distribution (page 3) with the market's density
 * from its own chain (page 1), against a lognormal at the stock's realized volatility.
 * Buckets run between neighbouring strikes, plus one beyond each end.
 */
export function distributionEdge(x: {
  quotes: Array<{ strike: number; bid: number; ask: number; mid: number }>;
  side: "call" | "put";
  strike: number;
  ask: number;
  spot: number;
  sigma: number;
  years: number;
  mu?: number;
  target?: number | null;
}): DistributionEdge | null {
  const c = impliedCurve(x.quotes, x.side);
  if (!c) return null;
  const k = c.strikes;
  const step = k.length > 1 ? (k[k.length - 1]! - k[0]!) / (k.length - 1) : 1;
  const payoff = (s: number) => Math.max(0, x.side === "call" ? s - x.strike : x.strike - s);
  const pAbove = (level: number) => modelAbove(x.spot, level, x.sigma, x.years, x.mu ?? 0);
  const points: Array<{ payoff: number; p: number; q: number }> = [];
  // Below the first strike, between each pair, above the last.
  points.push({ payoff: payoff(k[0]! - step / 2), p: 1 - pAbove(k[0]!), q: 1 - c.above[0]! });
  for (let i = 0; i < k.length - 1; i++) {
    points.push({ payoff: payoff((k[i]! + k[i + 1]!) / 2), p: pAbove(k[i]!) - pAbove(k[i + 1]!), q: c.above[i]! - c.above[i + 1]! });
  }
  points.push({ payoff: payoff(k[k.length - 1]! + step / 2), p: pAbove(k[k.length - 1]!), q: c.above[c.above.length - 1]! });
  const e = edgeIntegral(points);
  const beyond = (above: number) => (x.side === "call" ? above : 1 - above);
  const qTarget = typeof x.target === "number" ? beyond(impliedAbove(c, x.target)) : null;
  const pTarget = typeof x.target === "number" ? beyond(pAbove(x.target)) : null;
  const valueRatio = x.ask > 0 ? e.model / x.ask : null;
  const pct = (v: number) => `${Math.round(v * 100)}%`;
  const note =
    `at expiry the model values it at $${e.model.toFixed(2)}, the market's own curve at $${e.market.toFixed(2)}, paid $${x.ask.toFixed(2)}` +
    (qTarget !== null && pTarget !== null ? `; past the target: market ${pct(qTarget)}, model ${pct(pTarget)}` : "");
  return { ...e, qTarget, pTarget, valueRatio, note };
}

/**
 * The gate: skip a buy only when the price assumes clearly more than the model across
 * the whole distribution (model value under RICH_RATIO of the ask). The model has no
 * drift, so a directional signal is expected to pay somewhat more than it: only a large
 * gap (skew or volatility bid far above what the stock is doing) is called rich.
 */
export const RICH_RATIO = 0.6;
export function tooRich(d: DistributionEdge | null): string | null {
  if (!d || d.valueRatio === null || d.valueRatio >= RICH_RATIO) return null;
  return `the price assumes far more than the stock is doing: ${d.note} (model value ${Math.round(d.valueRatio * 100)}% of the price, needs ${Math.round(RICH_RATIO * 100)}%)`;
}
