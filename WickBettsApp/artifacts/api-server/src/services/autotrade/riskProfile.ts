// Risk profiles: Low / Moderate / High. Choosing one sets the account's sizing
// AND changes how the bot trades, not just the lot size:
//
//                      Low          Moderate (default)   High
//   risk per trade     0.5%         1%                   2%
//   daily loss stop    2%           4%                   6%  (3 full losers at most)
//   open positions     3            6                    10  (always one per symbol)
//   strategy lanes     active only  active + probation   active + probation
//                                   (probation half size) (probation full size)
//   confluences        SMA stack    proven ones required proven strongly (≥0.3R)
//                      always +     (≥0.15R edge)        required; weaker ones
//                      proven ones                       shown only
//                      (≥0.10R)
//   goal auto-sizing   none (asks)  up to 1.5x           up to 2x
//
// Every value still sits under the hard limits in risk.ts.
//
// Aggressive (10% a trade) only takes high-probability setups (laneGate):
// proven lanes only (no probation, demo included) with a ≥55% backtest win
// rate, profit factor ≥1.5, ≥+0.20R a trade over ≥40 trades and a positive
// last 30 days; the best one per symbol, 8 at most. At entry the SMA stack
// must agree and the market context must fully back it (no ¾ / half-size
// trades: it waits for a full-conviction setup instead).

import type { ConfluenceKey } from "./confluence.js";

/** Which lanes a profile may trade at all, beyond the pipeline's stages (aggressive only today). */
export interface LaneGate {
  /** Backtest win rate (0–1). */
  minWinRate: number;
  minProfitFactor: number;
  /** Average R per trade after costs. */
  minAvgR: number;
  /** Backtest trades. */
  minTrades: number;
  /** Last 30 days: average R must be at least this once there are minRecentTrades. */
  minRecentAvgR: number;
  minRecentTrades: number;
  /** Only the best-scoring qualifying lane per symbol. */
  onePerSymbol: boolean;
  /** Most lanes switched on at once (the best scores). */
  maxLanes: number;
}

/** The lane stats the gate reads (pipeline.ts LaneStats). */
export interface GateStats {
  trades?: number;
  winRate?: number;
  avgR?: number;
  profitFactor?: number | null;
  recentAvgR?: number | null;
  recentTrades?: number;
  score?: number;
}

/** Whether a lane is high-probability enough for the gate, and if not, the first reason why. */
export function laneQualifies(stage: string, stats: GateStats | null | undefined, g: LaneGate): { ok: true } | { ok: false; reason: string } {
  if (stage !== "active") return { ok: false, reason: `${stage} lane: aggressive trades proven (active) lanes only` };
  const s = stats ?? {};
  const n = s.trades ?? 0;
  const pct = (x: number) => `${Math.round(x * 100)}%`;
  if (n < g.minTrades) return { ok: false, reason: `${n} backtest trades (aggressive needs ${g.minTrades})` };
  if ((s.winRate ?? 0) < g.minWinRate) return { ok: false, reason: `${pct(s.winRate ?? 0)} wins (aggressive needs ${pct(g.minWinRate)})` };
  if (s.profitFactor !== null && s.profitFactor !== undefined && s.profitFactor < g.minProfitFactor) return { ok: false, reason: `profit factor ${s.profitFactor.toFixed(2)} (aggressive needs ${g.minProfitFactor})` };
  if ((s.avgR ?? 0) < g.minAvgR) return { ok: false, reason: `${(s.avgR ?? 0).toFixed(2)}R a trade (aggressive needs +${g.minAvgR.toFixed(2)}R)` };
  if ((s.recentTrades ?? 0) >= g.minRecentTrades && (s.recentAvgR ?? 0) < g.minRecentAvgR) return { ok: false, reason: `last 30 days ${(s.recentAvgR ?? 0).toFixed(2)}R a trade (aggressive needs it positive)` };
  return { ok: true };
}

/**
 * The lanes a gated profile switches on: those that qualify, the best score per
 * symbol (when onePerSymbol), then the top maxLanes. Others get the reason they're off.
 */
export function pickGatedLanes<T extends { id: string; symbol: string; stage: string; stats: GateStats | null | undefined }>(lanes: T[], g: LaneGate): { on: Set<string>; why: Map<string, string> } {
  const why = new Map<string, string>();
  const ok = lanes.filter((l) => {
    const q = laneQualifies(l.stage, l.stats, g);
    if (!q.ok) why.set(l.id, q.reason);
    return q.ok;
  });
  const score = (l: T) => l.stats?.score ?? 0;
  const best = new Map<string, T>();
  for (const l of ok) {
    const cur = best.get(l.symbol);
    if (!g.onePerSymbol || !cur || score(l) > score(cur)) best.set(g.onePerSymbol ? l.symbol : l.id, l);
  }
  for (const l of ok) if (g.onePerSymbol && best.get(l.symbol) !== l) why.set(l.id, `a better lane on ${l.symbol} takes its trades on aggressive`);
  const ranked = [...best.values()].sort((a, b) => score(b) - score(a));
  for (const l of ranked.slice(g.maxLanes)) why.set(l.id, `outside the top ${g.maxLanes} lanes by edge on aggressive`);
  return { on: new Set(ranked.slice(0, g.maxLanes).map((l) => l.id)), why };
}

export const AGGRESSIVE_GATE: LaneGate = {
  minWinRate: 0.55,
  minProfitFactor: 1.5,
  minAvgR: 0.2,
  minTrades: 40,
  minRecentAvgR: 0,
  minRecentTrades: 5,
  onePerSymbol: true,
  maxLanes: 8,
};

export type RiskProfile = "low" | "moderate" | "high" | "aggressive";
export const RISK_PROFILE_KEYS: RiskProfile[] = ["low", "moderate", "high", "aggressive"];

export interface ProfileSpec {
  label: string;
  riskPerTradePct: number;
  maxDailyLossPct: number;
  maxOpenPositions: number;
  /** Risk scale by lane stage (demo / live). */
  probation: { demo: number; live: number };
  /** Edge (R per trade) a confluence must show on a lane before it may block. */
  confluenceMinEdgeR: number;
  /** Confluences required whether or not they're proven on the lane. */
  alwaysRequire: ConfluenceKey[];
  /** Largest goal multiplier the agents may apply on their own. */
  goalAutoMax: number;
  /** Floor on risk per trade, after every scale-down (context, probation, goal protection). */
  minRiskPct?: number;
  /** Only high-probability lanes trade (see LaneGate). */
  laneGate?: LaneGate;
  /** Skip a trade the market context only partly backs (¾ or half size) instead of taking it smaller. */
  requireFullContext?: boolean;
  summary: string;
}

export const RISK_PROFILES: Record<RiskProfile, ProfileSpec> = {
  low: {
    label: "Low",
    riskPerTradePct: 0.5,
    maxDailyLossPct: 2,
    maxOpenPositions: 3,
    probation: { demo: 0, live: 0 },
    confluenceMinEdgeR: 0.1,
    alwaysRequire: ["sma"],
    goalAutoMax: 1,
    summary: "0.5% a trade, stop the session at −2%. Only proven lanes, with the trend (SMA stack) and every confluence that has shown an edge. Fewer, cleaner trades.",
  },
  moderate: {
    label: "Moderate",
    riskPerTradePct: 1,
    maxDailyLossPct: 4,
    maxOpenPositions: 6,
    probation: { demo: 0.5, live: 0 },
    confluenceMinEdgeR: 0.15,
    alwaysRequire: [],
    goalAutoMax: 1.5,
    summary: "1% a trade, stop the session at −4%. Proven lanes plus promising ones at half size; confluences that proved an edge are required.",
  },
  high: {
    label: "High",
    riskPerTradePct: 2,
    maxDailyLossPct: 6,
    maxOpenPositions: 10,
    probation: { demo: 1, live: 0.5 },
    confluenceMinEdgeR: 0.3,
    alwaysRequire: [],
    goalAutoMax: 2,
    summary: "2% a trade, stop the session at −6%. Promising lanes at full size; only strongly proven confluences block. More trades, bigger swings.",
  },
  aggressive: {
    label: "Aggressive",
    riskPerTradePct: 10,
    maxDailyLossPct: 30,
    // With auto risk on (default), the engine narrows this: one trade at a time under $1,000 (autoRisk.ts AGGRESSIVE_TIERS).
    maxOpenPositions: 3,
    // Proven (active) lanes only, demo and live: at 10% a trade there's no room to "prove" a lane.
    probation: { demo: 0, live: 0 },
    confluenceMinEdgeR: 0.15,
    // With the trend only (SMA stack), whether or not it has proven an edge on the lane yet.
    alwaysRequire: ["sma"],
    goalAutoMax: 1,
    minRiskPct: 10,
    laneGate: AGGRESSIVE_GATE,
    requireFullContext: true,
    summary: "High-probability setups only: proven lanes with ≥55% wins, profit factor ≥1.5 and a positive last 30 days, the best one per market (8 at most), with the trend and full market-context backing. 10% a trade under $1,000, one at a time; steps down to 7.5%, 5% and 3% as it grows (auto risk on). Session stops after two full losses, size halves after two losses in a row, halts 50% below its peak.",
  },
};

export function profileOf(v: unknown): RiskProfile {
  return v === "low" || v === "high" || v === "aggressive" ? v : "moderate";
}

/** Final risk % for an order: the profile's floor, never above the hard cap. */
export function floorRisk(pct: number, profile: unknown, cap: number): number {
  const min = RISK_PROFILES[profileOf(profile)].minRiskPct ?? 0;
  return Math.min(cap, Math.max(min, pct));
}
