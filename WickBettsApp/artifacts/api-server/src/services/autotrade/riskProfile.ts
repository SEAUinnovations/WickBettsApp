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
// Aggressive (10% a trade) only takes the best setups (laneGate). A lane gets in
// by either gauge:
//   backtest: an active lane with ≥45% wins, profit factor ≥1.5 and ≥+0.20R a
//             trade over ≥40 trades, its last 30 days positive;
//   record:   real results on the setup (the bots' real trades on that playbook
//             and market, plus the owner's hand trades its signal matched; see
//             manualStudy.ts) of ≥8 trades with ≥45% wins and ≥+0.20R a trade,
//             for a lane still learning or on probation (not benched or retired).
// Either gauge also takes a low-hit, big-payoff setup (the owner's own style:
// few winners that pay for the rest): ≥20% wins when it makes ≥+0.50R a trade.
// A losing record (≥8 trades, below 0R) keeps a lane out whatever its backtest
// says. The best one per market, 8 at most, ranked by backtest edge plus the
// record. At entry the SMA stack must agree and the market context must fully
// back it (no ¾ / half-size trades: it waits for a full-conviction setup).

import type { ConfluenceKey } from "./confluence.js";
import type { EdgeGate } from "./setupScore.js";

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
  /** Real trades (bots' + matched hand trades) needed before the record counts, for or against. */
  minRecordTrades: number;
  /**
   * Big-payoff exception to minWinRate: a setup winning at least payoffMinWinRate of the
   * time qualifies when it makes at least payoffMinAvgR a trade (few winners, large ones).
   */
  payoffMinWinRate: number;
  payoffMinAvgR: number;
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
  /** Real results on the setup: the bots' real trades plus the owner's matched hand trades. */
  record?: GateRecord | null;
}

export interface GateRecord {
  n: number;
  winRate: number;
  avgR: number;
  /** How many of n were the owner's hand trades. */
  hand: number;
}

const TRADABLE = new Set(["active", "probation", "learning"]);
const pct = (x: number) => `${Math.round(x * 100)}%`;
const rr = (x: number) => `${x >= 0 ? "+" : ""}${x.toFixed(2)}R`;
const recText = (r: GateRecord) => `${r.n} real trades${r.hand ? ` (${r.hand} by hand)` : ""}, ${pct(r.winRate)} wins, ${rr(r.avgR)} a trade`;

/** Win rate high enough: the normal bar, or the big-payoff bar when each trade pays enough. */
function winRateOk(winRate: number, avgR: number, g: LaneGate): boolean {
  return winRate >= g.minWinRate || (winRate >= g.payoffMinWinRate && avgR >= g.payoffMinAvgR);
}

/** Why the backtest alone doesn't qualify a lane, or null when it does. */
function backtestShort(stage: string, s: GateStats, g: LaneGate): string | null {
  const n = s.trades ?? 0;
  if (stage !== "active") return `${stage} lane`;
  if (n < g.minTrades) return `${n} backtest trades (needs ${g.minTrades})`;
  if (!winRateOk(s.winRate ?? 0, s.avgR ?? 0, g)) return `${pct(s.winRate ?? 0)} wins at ${rr(s.avgR ?? 0)} a trade (needs ${pct(g.minWinRate)}, or ${pct(g.payoffMinWinRate)} at ${rr(g.payoffMinAvgR)})`;
  if (s.profitFactor !== null && s.profitFactor !== undefined && s.profitFactor < g.minProfitFactor) return `profit factor ${s.profitFactor.toFixed(2)} (needs ${g.minProfitFactor})`;
  if ((s.avgR ?? 0) < g.minAvgR) return `${rr(s.avgR ?? 0)} a trade (needs ${rr(g.minAvgR)})`;
  if ((s.recentTrades ?? 0) >= g.minRecentTrades && (s.recentAvgR ?? 0) < g.minRecentAvgR) return `last 30 days ${rr(s.recentAvgR ?? 0)} a trade (needs it positive)`;
  return null;
}

/**
 * Whether a lane is good enough for the gate, by its backtest or by its real record
 * (bots' real trades + the owner's matched hand trades), and which gauge let it in;
 * if not, the reason.
 */
export function laneQualifies(stage: string, stats: GateStats | null | undefined, g: LaneGate): { ok: true; via: "backtest" | "record" } | { ok: false; reason: string } {
  if (!TRADABLE.has(stage)) return { ok: false, reason: `${stage} lane` };
  const s = stats ?? {};
  const rec = s.record && s.record.n >= g.minRecordTrades ? s.record : null;
  if (rec && rec.avgR < 0) return { ok: false, reason: `its real record loses: ${recText(rec)}` };
  const bt = backtestShort(stage, s, g);
  if (bt === null) return { ok: true, via: "backtest" };
  if (rec && winRateOk(rec.winRate, rec.avgR, g) && rec.avgR >= g.minAvgR) return { ok: true, via: "record" };
  const recNote = s.record?.n ? `; real record ${recText(s.record)}${s.record.n < g.minRecordTrades ? ` (counts from ${g.minRecordTrades})` : ""}` : "";
  return { ok: false, reason: `backtest: ${bt}${recNote}` };
}

/** Rank for the best-per-market pick: backtest edge, plus the real record once it counts. */
export function gateScore(s: GateStats | null | undefined, g: LaneGate): number {
  const rec = s?.record && s.record.n >= g.minRecordTrades ? s.record : null;
  return (s?.score ?? 0) + (rec ? rec.avgR * Math.min(1, rec.n / 20) * 0.5 : 0);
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
  const score = (l: T) => gateScore(l.stats, g);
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
  minWinRate: 0.45,
  minProfitFactor: 1.5,
  minAvgR: 0.2,
  minTrades: 40,
  minRecentAvgR: 0,
  minRecentTrades: 5,
  minRecordTrades: 8,
  payoffMinWinRate: 0.2,
  payoffMinAvgR: 0.5,
  onePerSymbol: true,
  maxLanes: 8,
};

/**
 * Starter size (owner, Dec 17): a with-trend setup for 1:2 or better that misses the
 * aggressive gate is taken at the broker's minimum lot instead of being skipped, as
 * long as its backtest still shows an edge. It keeps every other entry check (the
 * SMA stack, the 1H trend, chart patterns, market-context vetoes, spreads), uses a
 * milder setup-edge bar, and is skipped when the minimum lot would risk more than
 * maxRiskOfCash. LIVE included: the lane must have an edge, not yet a proven record.
 */
export const STARTER = {
  /** Trend-following playbooks only: pullbacks and EMA trend crosses. */
  playbooks: ["pullback_5m", "pullback_15m", "sma_entry_5m", "sma_entry_15m", "sma20_bounce_15m", "sma50_bounce_1h", "sma100_bounce_4h", "ema_15m", "ema_1h"] as string[],
  minRR: 2,
  minTrades: 20,
  /** Backtest average R must be above this (after costs). */
  minAvgR: 0,
  minProfitFactor: 1.1,
  /** Minimum lot at the stop may risk at most this share of cash. */
  maxRiskOfCash: 0.03,
  /** Setup-edge bar for starter trades (Moderate's, not Aggressive's). */
  edge: { minE: 0, minEV: 0.1 } as EdgeGate,
};

/** Whether a lane that missed the gate may still trade at starter (minimum) size. */
export function starterQualifies(
  playbook: string | null | undefined,
  stage: string,
  stats: GateStats | null | undefined,
  minRecordTrades = AGGRESSIVE_GATE.minRecordTrades,
): { ok: true } | { ok: false; reason: string } {
  if (!playbook || !STARTER.playbooks.includes(playbook)) return { ok: false, reason: "not a trend playbook" };
  if (stage !== "active" && stage !== "probation") return { ok: false, reason: `${stage} lane` };
  const s = stats ?? {};
  const n = s.trades ?? 0;
  if (n < STARTER.minTrades) return { ok: false, reason: `${n} backtest trades (starter needs ${STARTER.minTrades})` };
  if (!((s.avgR ?? 0) > STARTER.minAvgR)) return { ok: false, reason: `backtest ${rr(s.avgR ?? 0)} a trade (starter needs it positive)` };
  if (s.profitFactor !== null && s.profitFactor !== undefined && s.profitFactor < STARTER.minProfitFactor) {
    return { ok: false, reason: `profit factor ${s.profitFactor.toFixed(2)} (starter needs ${STARTER.minProfitFactor})` };
  }
  const rec = s.record;
  if (rec && rec.n >= minRecordTrades && rec.avgR < 0) return { ok: false, reason: `its real record loses: ${recText(rec)}` };
  return { ok: true };
}

export type RiskProfile = "low" | "moderate" | "high" | "aggressive";
export const RISK_PROFILE_KEYS: RiskProfile[] = ["low", "moderate", "high", "aggressive"];

export interface ProfileSpec {
  label: string;
  riskPerTradePct: number;
  maxDailyLossPct: number;
  maxOpenPositions: number;
  /**
   * Risk scale for probation (unproven) lanes (owner, Dec 16): demo is where lanes are
   * tested and learned, so probation lanes trade there at half size on every profile;
   * LIVE never tests: proven (active) lanes only. Everything else is the same on both.
   */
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
  /**
   * Setup edge needed to engage (setupScore.ts): price action + order flow + volume
   * combined (E, −1..+1) and the expected value it implies (EV, in R).
   */
  edge: EdgeGate;
  summary: string;
}

export const RISK_PROFILES: Record<RiskProfile, ProfileSpec> = {
  low: {
    label: "Low",
    riskPerTradePct: 0.5,
    maxDailyLossPct: 2,
    maxOpenPositions: 3,
    probation: { demo: 0.5, live: 0 },
    confluenceMinEdgeR: 0.1,
    alwaysRequire: ["sma"],
    goalAutoMax: 1,
    edge: { minE: 0.15, minEV: 0.2 },
    summary: "0.5% a trade, stop the session at −2%. Live: only proven lanes (demo also tests promising ones at half size), with the trend (SMA stack) and every confluence that has shown an edge. Fewer, cleaner trades.",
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
    edge: { minE: 0, minEV: 0.1 },
    summary: "1% a trade, stop the session at −4%. Live: proven lanes only (demo also tests promising ones at half size); confluences that proved an edge are required.",
  },
  high: {
    label: "High",
    riskPerTradePct: 2,
    maxDailyLossPct: 6,
    maxOpenPositions: 10,
    probation: { demo: 0.5, live: 0 },
    confluenceMinEdgeR: 0.3,
    alwaysRequire: [],
    goalAutoMax: 2,
    edge: { minE: -0.15, minEV: 0 },
    summary: "2% a trade, stop the session at −6%. Live: proven lanes only (demo also tests promising ones at half size); only strongly proven confluences block. More trades, bigger swings.",
  },
  aggressive: {
    label: "Aggressive",
    riskPerTradePct: 10,
    maxDailyLossPct: 30,
    // With auto risk on (default), the engine narrows this: one trade at a time under $1,000 (autoRisk.ts AGGRESSIVE_TIERS).
    maxOpenPositions: 3,
    // Live: proven (active) lanes only; demo tests the rest at half size.
    probation: { demo: 0.5, live: 0 },
    confluenceMinEdgeR: 0.15,
    // With the trend only (SMA stack), whether or not it has proven an edge on the lane yet.
    alwaysRequire: ["sma"],
    goalAutoMax: 1,
    minRiskPct: 10,
    laneGate: AGGRESSIVE_GATE,
    requireFullContext: true,
    // The strictest: price action, order flow and volume clearly with it, and a solid expected value.
    // minE = full size; weaker edges (down to the hard floor) trade smaller (setupScore.ts edgeDecision).
    edge: { minE: 0.25, minEV: 0.15 },
    summary: "Best setups only: lanes with ≥45% wins (or ≥20% when each trade makes ≥+0.50R), profit factor ≥1.5 and ≥+0.20R a trade in the backtest, or a real record (bot and hand trades on the setup) that good; the best one per market (8 at most), with the trend and full market-context backing. 10% a trade under $1,000, one at a time; steps down to 7.5%, 5% and 3% as it grows (auto risk on). Session stops after two full losses, size halves after two losses in a row, halts 50% below its peak.",
  },
};

export function profileOf(v: unknown): RiskProfile {
  return v === "low" || v === "high" || v === "aggressive" ? v : "moderate";
}

/**
 * Final risk % for an order: the profile's floor, never above the hard cap. A risk you set
 * yourself (ownRisk: a % other than the profile's, or a fixed $ amount) isn't raised to the floor.
 */
export function floorRisk(pct: number, profile: unknown, cap: number, ownRisk = false): number {
  const min = ownRisk ? 0 : (RISK_PROFILES[profileOf(profile)].minRiskPct ?? 0);
  return Math.min(cap, Math.max(min, pct));
}
