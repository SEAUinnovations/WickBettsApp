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

import type { ConfluenceKey } from "./confluence.js";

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
    // Live money only goes to proven (active) lanes; promising lanes keep trading full size on demo.
    probation: { demo: 1, live: 0 },
    confluenceMinEdgeR: 0.15,
    alwaysRequire: [],
    goalAutoMax: 1,
    minRiskPct: 10,
    summary: "10% a trade while the account is under $1,000, one trade at a time; steps down to 7.5%, 5% and 3% as it grows (with auto risk on). Session stops after two full losses (−20%), size halves after two losses in a row, and the bot halts 50% below its peak. Live trades only proven lanes.",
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
