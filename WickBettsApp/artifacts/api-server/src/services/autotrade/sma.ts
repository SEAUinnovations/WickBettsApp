// 20 / 50 / 100 SMA confluence across 15m, 1H, 4H and 1D (pure; sma.test.ts).
//
// Each timeframe gets a stack score from −1 to +1, from four checks worth
// ¼ each: price above the 20, 20 above 50, 50 above 100, price above 100.
// A full bull stack (price > 20 > 50 > 100) is +1, a full bear stack −1.
// The timeframes are blended (higher ones count more) into one score, and a
// trade only goes ahead when that score agrees with its direction by at least
// the strategy's minimum (default +0.25 for longs, −0.25 for shorts).

import type { Bar } from "./strategy.js";

export const SMA_PERIODS = [20, 50, 100] as const;
export const SMA_TFS = ["15m", "1H", "4H", "1D"] as const;
export type SmaTf = (typeof SMA_TFS)[number];
export const SMA_TF_MS: Record<SmaTf, number> = { "15m": 900_000, "1H": 3_600_000, "4H": 14_400_000, "1D": 86_400_000 };
export const SMA_TF_WEIGHTS: Record<SmaTf, number> = { "15m": 0.15, "1H": 0.25, "4H": 0.3, "1D": 0.3 };
export const DEFAULT_SMA_MIN_SCORE = 0.25;

/** Simple moving average; null until there are n values. */
export function sma(values: number[], n: number): Array<number | null> {
  const out: Array<number | null> = new Array(values.length).fill(null);
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    sum += values[i]!;
    if (i >= n) sum -= values[i - n]!;
    if (i >= n - 1) out[i] = sum / n;
  }
  return out;
}

export interface MaState {
  tf: SmaTf;
  close: number;
  sma20: number | null;
  sma50: number | null;
  sma100: number | null;
  /** −1 … +1 (see top of file). */
  score: number;
  label: string;
}

/** Stack score from a close and its three SMAs; missing SMAs are skipped. */
export function stackScore(close: number, s20: number | null, s50: number | null, s100: number | null): { score: number; label: string } {
  const checks: number[] = [];
  if (s20 !== null) checks.push(close > s20 ? 1 : -1);
  if (s20 !== null && s50 !== null) checks.push(s20 > s50 ? 1 : -1);
  if (s50 !== null && s100 !== null) checks.push(s50 > s100 ? 1 : -1);
  if (s100 !== null) checks.push(close > s100 ? 1 : -1);
  if (!checks.length) return { score: 0, label: "not enough bars" };
  const score = checks.reduce((a, b) => a + b, 0) / checks.length;
  const label = score === 1 ? "bull stack" : score === -1 ? "bear stack" : score > 0 ? "leaning bull" : score < 0 ? "leaning bear" : "mixed";
  return { score, label };
}

/** Precomputed SMAs for a bar series, so backtests can look up any time fast. */
export interface MaSeries {
  tf: SmaTf;
  t: number[];
  c: number[];
  s20: Array<number | null>;
  s50: Array<number | null>;
  s100: Array<number | null>;
}

export function maSeries(tf: SmaTf, bars: Bar[]): MaSeries {
  const sorted = [...bars].sort((a, b) => a.t - b.t);
  const c = sorted.map((b) => b.c);
  return { tf, t: sorted.map((b) => b.t), c, s20: sma(c, 20), s50: sma(c, 50), s100: sma(c, 100) };
}

/** State as of time `at`: the last bar that had closed by then. */
export function maStateAt(series: MaSeries, at: number): MaState | null {
  const len = SMA_TF_MS[series.tf];
  let lo = 0, hi = series.t.length - 1, idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (series.t[mid]! + len <= at) {
      idx = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  if (idx < 0) return null;
  const close = series.c[idx]!;
  const s20 = series.s20[idx] ?? null, s50 = series.s50[idx] ?? null, s100 = series.s100[idx] ?? null;
  const { score, label } = stackScore(close, s20, s50, s100);
  return { tf: series.tf, close, sma20: s20, sma50: s50, sma100: s100, score, label };
}

export interface MaConfluence {
  /** Weighted −1 … +1 across the timeframes that had data. */
  score: number;
  /** Share of the total weight that had data (0–1). */
  coverage: number;
  states: MaState[];
}

export function maConfluence(states: Array<MaState | null>): MaConfluence {
  const have = states.filter((s): s is MaState => s !== null && s.label !== "not enough bars");
  const w = have.reduce((a, s) => a + SMA_TF_WEIGHTS[s.tf], 0);
  const score = w > 0 ? have.reduce((a, s) => a + s.score * SMA_TF_WEIGHTS[s.tf], 0) / w : 0;
  return { score, coverage: w, states: have };
}

export interface SmaVerdict {
  ok: boolean;
  /** One line for the activity log and the trade plan. */
  reason: string;
  /** Score in the trade's direction (+ = agrees). */
  agreement: number;
}

const short = (s: MaState) => `${s.tf} ${s.label}`;

/**
 * Gate: the blended SMA score must agree with the trade by at least minScore.
 * With too little history (under 30% of the weight), it lets the trade
 * through and says so rather than blocking on missing data.
 */
export function smaGate(conf: MaConfluence, side: "buy" | "sell", minScore = DEFAULT_SMA_MIN_SCORE): SmaVerdict {
  const agreement = side === "buy" ? conf.score : -conf.score;
  const detail = conf.states.map(short).join(", ");
  if (conf.coverage < 0.3) return { ok: true, agreement, reason: `SMA confluence: not enough history (${detail || "none"}), not used` };
  const signed = `${conf.score >= 0 ? "+" : ""}${conf.score.toFixed(2)}`;
  if (agreement >= minScore) return { ok: true, agreement, reason: `SMA confluence ${signed} agrees (${detail})` };
  return {
    ok: false,
    agreement,
    reason: `SMA confluence ${signed} doesn't back a ${side === "buy" ? "long" : "short"} (needs ${side === "buy" ? "+" : "−"}${minScore.toFixed(2)}; ${detail})`,
  };
}

/** Which SMA (if any) price is sitting on, for the trade plan ("pullback to the 50 on 1H"). */
export function nearestSma(s: MaState, atr: number): string | null {
  const opts = [
    [20, s.sma20],
    [50, s.sma50],
    [100, s.sma100],
  ] as const;
  let best: { p: number; d: number } | null = null;
  for (const [p, v] of opts) {
    if (v === null) continue;
    const d = Math.abs(s.close - v);
    if (d <= atr * 0.5 && (!best || d < best.d)) best = { p, d };
  }
  return best ? `price on the ${best.p} SMA (${s.tf})` : null;
}

/** The SMA settings stored in a strategy's params (on by default). */
export function smaSettings(params: unknown): { enabled: boolean; minScore: number } {
  const o = params && typeof params === "object" ? (params as Record<string, unknown>) : {};
  const minScore = Number(o.smaMinScore);
  return {
    enabled: o.smaFilter === undefined ? true : o.smaFilter === 1 || o.smaFilter === true,
    minScore: Number.isFinite(minScore) && minScore >= 0 && minScore <= 1 ? minScore : DEFAULT_SMA_MIN_SCORE,
  };
}
