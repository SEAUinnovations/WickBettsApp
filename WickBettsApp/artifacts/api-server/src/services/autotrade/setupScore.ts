// One number for how good a setup is (Dec 2026): price action, order flow and
// volume read together, for the trade's side, then turned into a win probability
// and an expected value. Every bot's entries go through it, and the learning
// pipeline tags every backtest trade with it so each lane learns which of the
// three actually pays on its market (learnedWeights).
//
//   PA  price action  = mean of: candle pattern at a key level (in context; counts double:
//                       long-wick rejections and liquidity grabs are the priority reads),
//                       market structure (higher highs/lows for a long), trend
//                       (EMA20 vs EMA50), room to the next level in the way
//   OF  order flow    = mean of: cumulative delta slope, the signal bar's delta
//   V   volume        = mean of: relative volume on the signal bar, where price
//                       sits against the volume profile's value area
//   CP  chart pattern = the market's confirmed daily / 4H pattern (vision agent,
//                       vision/visionAgent.ts): ±(2p − 1)·2, p its measured probability,
//                       + when it points the trade's way, − when against; absent → dropped
//   Each part is −1..+1 for the trade's side (+ agrees).
//
//   E   = wPA·PA + wOF·OF + wV·V + wCP·CP  (weights renormalised over the parts that have data)
//   p   = σ( logit(p₀) + K·E )            p₀ = the lane's own win rate (clamped 15–85%)
//   EV  = p·RR − (1 − p)                  in R, RR = target / stop
//
// Default weights 0.40 / 0.25 / 0.20 / 0.15, plus 0.15 for the AI chart read (vision/chartRead.ts),
// renormalised over the parts present (without a pattern or a read: ~0.47 / 0.29 / 0.24); a
// lane's backtest re-weights PA / OF / V by how much each has proven to separate winners
// from losers there. Pure.

import { keyLevels, readCandlesAt } from "./candles.js";
import { atr, ema, swingPivots, type Side } from "./strategy.js";
import { barDelta, volumeConfluence, type VBar } from "./volume.js";
import type { ConfluenceStat } from "./confluence.js";

export interface EdgeWeights {
  pa: number;
  of: number;
  vol: number;
  /** Chart pattern (vision agent). */
  cp: number;
  /** AI chart read (vision/chartRead.ts): long / short with a confidence. */
  ai: number;
}
export const DEFAULT_WEIGHTS: EdgeWeights = { pa: 0.4, of: 0.25, vol: 0.2, cp: 0.15, ai: 0.15 };

/** The chart-pattern part for a side: + with the pattern, − against, scaled by its probability. */
export function chartPatternPart(side: Side, pattern: { side: Side; p: number } | null | undefined): number | null {
  if (!pattern) return null;
  const strength = clip((pattern.p - 0.5) * 4);
  return pattern.side === side ? strength : -strength;
}
/** Logit slope: E = +1 lifts a 45% setup to ~79%, E = −1 drops it to ~16%. */
export const EDGE_K = 1.5;

export interface EdgeRead {
  /** −1..+1: the setup's edge for this side. */
  e: number;
  parts: { pa: number | null; of: number | null; vol: number | null; cp: number | null; ai: number | null };
  /** Price-action sub-reads (−1..+1, null without data). */
  pa: { candles: number | null; structure: number | null; trend: number | null; room: number | null };
  weights: EdgeWeights;
  /** Win probability and expected value in R. */
  p: number;
  ev: number;
  note: string;
}

const clip = (x: number) => Math.max(-1, Math.min(1, x));
const mean = (xs: Array<number | null>) => {
  const v = xs.filter((x): x is number => x !== null && Number.isFinite(x));
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
};
const logit = (p: number) => Math.log(p / (1 - p));
const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));

/** Price action for the side: candle at a level, structure, trend, room. */
export function priceAction(bars: VBar[], side: Side): EdgeRead["pa"] {
  const dir = side === "buy" ? 1 : -1;
  const n = bars.length;
  const out: EdgeRead["pa"] = { candles: null, structure: null, trend: null, room: null };
  if (n < 60) return out;
  const a = atr(bars, 14).at(-1);
  if (!a || !Number.isFinite(a) || a <= 0) return out;
  const levels = keyLevels(bars, a);

  // Candle: the newest in-context pattern in the last 3 bars, weighted by its context score.
  for (let i = n - 1; i >= n - 3; i--) {
    const reads = readCandlesAt(bars, i, levels).filter((r) => r.inContext);
    if (!reads.length) continue;
    out.candles = clip(reads.reduce((s, r) => s + r.bias * r.score, 0) * dir);
    break;
  }
  // No in-context pattern in the last 3 bars: neutral, not against.
  if (out.candles === null) out.candles = 0;

  // Structure: the last two swing highs and lows. HH+HL is an uptrend, LH+LL a downtrend.
  const piv = swingPivots(bars.slice(-120), 3);
  const highs = piv.filter((p) => p.kind === "high").slice(-2);
  const lows = piv.filter((p) => p.kind === "low").slice(-2);
  if (highs.length === 2 && lows.length === 2) {
    const up = (highs[1]!.price > highs[0]!.price ? 0.5 : -0.5) + (lows[1]!.price > lows[0]!.price ? 0.5 : -0.5);
    out.structure = clip(up * dir);
  }

  // Trend: EMA20 vs EMA50, scaled by how far apart they are in ATR (1 ATR apart = full).
  const closes = bars.map((b) => b.c);
  const f = ema(closes, 20).at(-1);
  const s = ema(closes, 50).at(-1);
  if (f !== undefined && s !== undefined && Number.isFinite(f) && Number.isFinite(s)) out.trend = clip(((f - s) / a) * dir);

  // Room: distance to the nearest key level in the trade's way, in ATR. ≥1.5 ATR clear = +1, <0.5 = −1.
  const price = bars[n - 1]!.c;
  const ahead = levels.map((l) => (l.price - price) * dir).filter((d) => d > a * 0.1);
  const nearest = ahead.length ? Math.min(...ahead) / a : 3;
  out.room = nearest >= 1.5 ? 1 : nearest < 0.5 ? -1 : (nearest - 1) * 2;
  return out;
}

/** Order flow for the side: delta slope over 20 bars and the signal bar's own delta. */
export function orderFlow(bars: VBar[], side: Side): number | null {
  const dir = side === "buy" ? 1 : -1;
  const v = volumeConfluence(bars, side);
  const last = bars[bars.length - 1];
  const barD = last && (last.v ?? 0) > 0 ? barDelta(last) / (last.v as number) : null;
  return mean([v.cvdSlope === null ? null : clip((v.cvdSlope * dir) / 0.2), barD === null ? null : clip(barD * dir * 1.5)]);
}

/** Volume for the side: relative volume and the profile's value area. */
export function volumeRead(bars: VBar[], side: Side): number | null {
  const v = volumeConfluence(bars, side);
  if (v.score === null) return null;
  return mean([v.rvol === null ? null : v.parts.rvol, v.profile === null ? null : v.parts.profile]);
}

/**
 * The whole read. baseWinRate: the lane's own win rate (backtest), rr: target / stop.
 * weights: the lane's learned weights, or the defaults.
 */
export function edgeScore(bars: VBar[], side: Side, opts: { baseWinRate?: number | null; rr?: number | null; weights?: EdgeWeights | null; pattern?: { side: Side; p: number } | null; aiRead?: number | null } = {}): EdgeRead {
  const pa = priceAction(bars, side);
  // Candles (patterns at levels, long-wick rejections, liquidity grabs) count double in PA (owner, Dec 16).
  const parts = { pa: mean([pa.candles, pa.candles, pa.structure, pa.trend, pa.room]), of: orderFlow(bars, side), vol: volumeRead(bars, side), cp: chartPatternPart(side, opts.pattern), ai: opts.aiRead ?? null };
  const w = opts.weights ?? DEFAULT_WEIGHTS;
  let wsum = 0;
  let e = 0;
  for (const k of ["pa", "of", "vol", "cp", "ai"] as const) {
    const x = parts[k];
    if (x === null) continue;
    e += w[k] * x;
    wsum += w[k];
  }
  e = wsum > 0 ? clip(e / wsum) : 0;
  const p0 = Math.max(0.15, Math.min(0.85, opts.baseWinRate ?? 0.45));
  const p = sigmoid(logit(p0) + EDGE_K * e);
  const rr = opts.rr && opts.rr > 0 ? opts.rr : 2;
  const ev = p * rr - (1 - p);
  const f = (x: number | null) => (x === null ? "n/a" : `${x >= 0 ? "+" : ""}${x.toFixed(2)}`);
  return {
    e,
    parts,
    pa,
    weights: w,
    p,
    ev,
    note: `edge ${f(e)} (price action ${f(parts.pa)}, order flow ${f(parts.of)}, volume ${f(parts.vol)}${parts.cp !== null ? `, chart pattern ${f(parts.cp)}` : ""}${parts.ai !== null ? `, AI chart read ${f(parts.ai)}` : ""}) → ${Math.round(p * 100)}% win odds, EV ${f(ev)}R at 1:${rr.toFixed(1)}`,
  };
}

/** Learning-pipeline tags: does the combined edge (and the price action alone) back the trade? */
export function edgeTags(bars: VBar[], side: Side): { edge: boolean | null; pa: boolean | null } {
  const r = edgeScore(bars, side);
  const tag = (x: number | null, cut: number) => (x === null ? null : x >= cut ? true : x <= -cut ? false : null);
  return { edge: tag(r.e, 0.2), pa: tag(r.parts.pa, 0.2) };
}

/**
 * A lane's weights, learned from its backtest: each part's default weight is scaled
 * by how much trades with it agreeing beat trades with it against (its edge in R),
 * once that split has enough trades. A part that proved nothing keeps its default;
 * one that proved negative drops to a floor. Renormalised to sum to 1.
 */
export function learnedWeights(conf: Partial<Record<string, ConfluenceStat>> | null | undefined, minTrades = { with: 12, against: 6 }): EdgeWeights {
  const pick = { pa: conf?.pa, of: conf?.flow, vol: conf?.volume };
  const w = { ...DEFAULT_WEIGHTS };
  let learned = false;
  for (const k of ["pa", "of", "vol"] as const) {
    const c = pick[k];
    if (!c || c.with.n < minTrades.with || c.against.n < minTrades.against) continue;
    learned = true;
    // +0.30R edge doubles the weight; 0R or worse drops it to a quarter.
    w[k] = DEFAULT_WEIGHTS[k] * Math.max(0.25, Math.min(2, 1 + c.edgeR / 0.3));
  }
  // Nothing proven: the defaults as they are (the equation renormalises over the parts present anyway).
  if (!learned) return w;
  const s = w.pa + w.of + w.vol + w.cp + w.ai;
  return { pa: w.pa / s, of: w.of / s, vol: w.vol / s, cp: w.cp / s, ai: w.ai / s };
}

export interface EdgeGate {
  /** Combined edge needed (−1..+1). */
  minE: number;
  /** Expected value needed, in R. */
  minEV: number;
}

/** Engage or not, with the reason. */
export function edgeEngage(r: EdgeRead, g: EdgeGate): { ok: true } | { ok: false; reason: string } {
  if (r.e < g.minE) return { ok: false, reason: `setup edge too weak: ${r.note} (needs edge ≥ ${g.minE >= 0 ? "+" : ""}${g.minE.toFixed(2)})` };
  if (r.ev < g.minEV) return { ok: false, reason: `expected value too low: ${r.note} (needs EV ≥ ${g.minEV >= 0 ? "+" : ""}${g.minEV.toFixed(2)}R)` };
  return { ok: true };
}
