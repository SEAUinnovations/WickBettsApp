// "How to Find an Edge in the Options Market" (Liquid, 8 pages, shared by the owner Dec 18, 2026),
// as the lab's rules. Pure: no I/O. Tested in edgeMath.test.ts against the guide's worked examples.
//
//  01/03  Edge is an integral: the payoff weighted by (your probability − the price's). The lab's
//         version is the strike planner's EV, p·TP − (1−p)·SL, in % of the premium.
//  02     The volatility risk premium is the base rate: buyers start behind (optionsMath.ts).
//  04     Name the Greek you are paid for (genesisOptions.ts greeksConfluence).
//  05     Calibration beats conviction: write the probability down, score it afterward (Brier),
//         and size from the record, not from how sure the model feels.
//  06     A good record can be luck: t ≈ SR·√T, correlated trades are not separate evidence
//         (N_eff), and testing many ideas raises the bar (P = 1 − (1 − α)^m).
//  07     If the edge doesn't survive the spread and fees, it is not an edge.
//  08     Size to survive: Kelly f* = (b·p − (1 − p)) / b, staked at half or less.

import type { LaneStats } from "./lanes.js";

// ── 07 Costs ────────────────────────────────────────────────────────────────

/**
 * Round-trip cost of a long option, in % of the price paid: buying at the ask and
 * selling at the bid loses the whole spread, plus fees both ways.
 * Guide: quoted 1.90 / 2.10 → 0.20 round trip; on a 2.10 entry that's 9.5%.
 */
export function roundTripCostPct(bid: number, ask: number, feesUsdPerSide = 0): number {
  if (!(ask > 0)) return 100;
  const spread = Math.max(0, ask - Math.max(0, bid));
  return ((spread + (2 * feesUsdPerSide) / 100) / ask) * 100;
}

/**
 * Expected value per trade in % of the premium, after costs (guide 07: Net = Edge − costs).
 * p: probability of the take-profit before the stop; tp/sl: % of the premium.
 */
export function netEdgePct(p: number, tpPct: number, slPct: number, costPct: number): number {
  return p * tpPct - (1 - p) * slPct - costPct;
}

// ── 05 Calibration ──────────────────────────────────────────────────────────

/** Brier score: mean of (p − o)². Lower is better; calling everything 50% scores 0.25. */
export function brierScore(rows: Array<{ p: number; hit: boolean }>): number | null {
  if (!rows.length) return null;
  return rows.reduce((a, r) => a + (r.p - (r.hit ? 1 : 0)) ** 2, 0) / rows.length;
}

export interface Calibration {
  /** Scored forecasts. */
  n: number;
  brier: number | null;
  /** Mean forecast probability and the observed hit rate. */
  predicted: number | null;
  observed: number | null;
  /** observed / predicted: < 1 means the model is overconfident. 1 until the sample is big enough. */
  ratio: number;
  /** True once there are enough scored forecasts to act on. */
  trusted: boolean;
  verdict: string;
}

/** Forecasts needed before the record overrides the model. */
export const CALIBRATION_MIN = 20;

/**
 * How well the lab's probabilities match what happened. With enough forecasts, the
 * observed hit rate rescales the model's probabilities (sized from the record):
 * an overconfident model's 60% becomes what 60% calls actually delivered.
 */
export function calibrate(rows: Array<{ p: number; hit: boolean }>, min = CALIBRATION_MIN): Calibration {
  const n = rows.length;
  const brier = brierScore(rows);
  if (!n) return { n, brier, predicted: null, observed: null, ratio: 1, trusted: false, verdict: "no scored forecasts yet" };
  const predicted = rows.reduce((a, r) => a + r.p, 0) / n;
  const observed = rows.filter((r) => r.hit).length / n;
  const trusted = n >= min && predicted > 0;
  const ratio = trusted ? Math.max(0.25, Math.min(1.5, observed / predicted)) : 1;
  const pct = (x: number) => `${Math.round(x * 100)}%`;
  const verdict =
    !trusted ? `${n} of ${min} forecasts scored: model probabilities used as is`
    : brier !== null && brier > 0.25 ? `Brier ${brier.toFixed(3)} is worse than a coin flip (0.25): called ${pct(predicted)}, hit ${pct(observed)}; probabilities scaled ×${ratio.toFixed(2)}`
    : `Brier ${brier!.toFixed(3)}: called ${pct(predicted)}, hit ${pct(observed)}; probabilities scaled ×${ratio.toFixed(2)}`;
  return { n, brier, predicted, observed, ratio, trusted, verdict };
}

/** A model probability adjusted by the record (never above 0.95). */
export function calibrated(p: number, c: Pick<Calibration, "ratio">): number {
  return Math.max(0, Math.min(0.95, p * c.ratio));
}

// ── 06 Sample size and multiple testing ─────────────────────────────────────

/** Effective number of independent trades: N / (1 + (N − 1)ρ). Ten trades at ρ = 0.6 ≈ 1.6. */
export function effectiveN(n: number, rho: number): number {
  if (n <= 0) return 0;
  return n / (1 + (n - 1) * Math.max(0, Math.min(1, rho)));
}

/** Chance at least one of m worthless strategies looks significant at level α: 1 − (1 − α)^m. */
export function familyFalsePositive(alpha: number, m: number): number {
  return 1 - (1 - alpha) ** Math.max(0, m);
}

/**
 * t-statistic of the mean R, with trades on the same day summed into one
 * observation: same-day trades share the tape, so they are not separate
 * evidence (guide 06). t = mean / (sd / √days).
 */
export function recordT(trades: Array<{ date: string; r: number }>): { t: number; days: number } {
  const byDay = new Map<string, number>();
  for (const x of trades) byDay.set(x.date, (byDay.get(x.date) ?? 0) + x.r);
  const d = [...byDay.values()];
  const n = d.length;
  if (n < 2) return { t: 0, days: n };
  const mean = d.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(d.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1));
  if (sd === 0) return { t: mean > 0 ? 99 : mean < 0 ? -99 : 0, days: n };
  return { t: mean / (sd / Math.sqrt(n)), days: n };
}

/** Years of record a Sharpe ratio needs to reach t: (t / SR)². Sharpe 1.0 → 4 years, 0.5 → 16. */
export function yearsToSignificance(sharpe: number, t = 2): number {
  return sharpe > 0 ? (t / sharpe) ** 2 : Infinity;
}

// ── 08 Sizing ───────────────────────────────────────────────────────────────

/** Kelly fraction for a bet that wins b per unit risked with probability p: (b·p − (1 − p)) / b, never below 0. */
export function kelly(p: number, b: number): number {
  if (!(b > 0)) return 0;
  return Math.max(0, (b * p - (1 - p)) / b);
}

/**
 * Contracts to buy: half Kelly of the account, where a contract's worst case is
 * its whole premium (a long option can gap through its stop). Zero when the edge is
 * zero. Whole contracts only, so a fraction under one is zero (guide 07: one contract
 * can be eight times too large); the caller decides whether a lane on test still
 * takes its single contract.
 */
export function kellyContracts(x: { p: number; b: number; equity: number; premium: number; fraction?: number; max?: number }): { contracts: number; full: number; stake: number; exact: number } {
  const full = kelly(x.p, x.b);
  const stake = full * (x.fraction ?? 0.5);
  const perContract = x.premium * 100;
  const exact = perContract > 0 ? (stake * x.equity) / perContract : 0;
  return { contracts: Math.min(x.max ?? 5, Math.floor(exact)), full, stake, exact };
}

// ── At entry ────────────────────────────────────────────────────────────────

/**
 * Guide 05 + 07 at the moment of entry: the planner's P(take-profit) scaled by how the
 * horizon's past calls actually did, then the expected value left after buying the ask and
 * selling the bid (plus fees). "If the edge does not survive the spread and the fees, it is
 * not an edge." Without a probability (no Greeks: the modeled SPX chain, swings), the round
 * trip may not eat half the target.
 */
export function costGate(pick: { bid: number; ask: number } | undefined, pTp: number | null | undefined, p: { tpPct: number; slPct: number }, c: { ratio: number; trusted: boolean } | undefined, feesUsdPerSide = 0): { ok: boolean; reason?: string; features: Record<string, unknown> } {
  if (!pick) return { ok: true, features: {} };
  const costPct = roundTripCostPct(pick.bid, pick.ask, feesUsdPerSide);
  if (typeof pTp !== "number") {
    const ok = costPct < p.tpPct / 2;
    return { ok, reason: ok ? undefined : `round trip costs ${costPct.toFixed(0)}% of the premium, over half the +${p.tpPct}% target`, features: { costPct: round2(costPct) } };
  }
  const pCal = c ? calibrated(pTp, c) : pTp;
  const net = netEdgePct(pCal, p.tpPct, p.slPct, costPct);
  const ok = net > 0;
  const prob = `P(TP) ${Math.round(pCal * 100)}%${c?.trusted ? ` (model ${Math.round(pTp * 100)}%, scaled by the record)` : ""}`;
  return {
    ok,
    reason: ok ? undefined : `no edge after costs: ${prob} × +${p.tpPct}% − ${Math.round((1 - pCal) * 100)}% × ${p.slPct}% − ${costPct.toFixed(0)}% spread and fees = ${net.toFixed(0)}%`,
    features: { costPct: round2(costPct), pTpCalibrated: round2(pCal), netEvPct: round2(net) },
  };
}
const round2 = (x: number) => Math.round(x * 100) / 100;

/**
 * Guide 08: the lane's Kelly stake from its record (backtest worth 10 trades, paper
 * fills one each), in R: p = blended win rate, b = the average win in R implied by
 * expectancy (E = p·b − (1 − p)).
 */
export function laneKelly(l: { backtest: unknown; paper: unknown }, p: { tpPct: number; slPct: number }, premium: number, equity: number, maxQty = 5) {
  const bt = ((l.backtest as { stats?: LaneStats } | null)?.stats ?? null) as LaneStats | null;
  const paper = (l.paper as LaneStats | null) ?? null;
  const n = paper?.trades ?? 0;
  const w = (bt ? 10 : 0) + n;
  if (!w) return null;
  const pWin = ((bt?.winRate ?? 0) * (bt ? 10 : 0) + (paper?.winRate ?? 0) * n) / w;
  const expR = ((bt?.expectancyR ?? 0) * (bt ? 10 : 0) + (paper?.expectancyR ?? 0) * n) / w;
  const b = pWin > 0 ? (expR + (1 - pWin)) / pWin : p.tpPct / p.slPct;
  return { pWin: round2(pWin), b: round2(b), ...kellyContracts({ p: pWin, b, equity, premium, fraction: 0.5, max: maxQty }) };
}

