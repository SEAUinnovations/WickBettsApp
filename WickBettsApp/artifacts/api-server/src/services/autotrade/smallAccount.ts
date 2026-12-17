// Small account mode (owner, Dec 17 2026). Pure; wired in runner.ts and pipelineRunner.ts.
//
// Why: WICKBOT (live, ~$150 cash, Aggressive) took no bot trade for two sessions. Every
// signal had to clear, all at once: aggressive's best-setups list (7 lanes on live),
// the 20/50/100 SMA stack agreeing on every timeframe from 15m to 1D, full market-context
// backing (no ¾ / half size), a setup edge of +0.25 with EV +0.30R, the 1H trend, chart
// patterns and spreads. The key-level reversal lanes that fire most are counter to the
// SMA stack by design, so they were blocked every time.
//
// Small account mode trades a small account more often, but never bigger:
//   size        always the broker's minimum lot (or your own lot cap), and only when
//               that lot at the stop risks ≤ maxRiskOfCash of cash; otherwise skipped
//   lanes       any lane graded active or probation whose backtest still shows an edge
//               (≥ minTrades trades, avg R > 0, profit factor ≥ minProfitFactor) and whose
//               real record isn't losing; LIVE included, at the minimum lot
//   checks      the SMA stack is no longer required on every timeframe (a confluence the
//               lane's backtest proved still blocks); partial market-context backing is
//               fine; edge bar = smallEdge. Kept: 1H trend, chart-pattern and AI-read
//               vetoes, market-context vetoes, spreads, stops, session loss limit
//   open        up to maxOpen trades at once, one per market
//   trailing    tighter: break-even at +0.4R, trail 0.6R behind the best price from the
//               first profit, +0.2R locked at +1R, 0.4R behind from +1.5R
//   drought     no bot entry in the whole previous session (one full session with no
//               trade): learning lanes with a backtest edge may trade too, and the edge
//               bar drops to droughtEdge, so a second session in a row without a
//               trade is very unlikely. An alert names the session's top block reasons.
//
// Mode per account (riskState.small.mode): "auto" (default) is on while cash is under
// autoBelowCash; "on" and "off" force it.

import { BREAKEVEN, TRAIL, type TrailParams } from "./trailing.js";
import type { EdgeGate } from "./setupScore.js";

export type SmallMode = "auto" | "on" | "off";

export const SMALL_ACCOUNT = {
  autoBelowCash: 1000,
  /** The minimum lot at the stop may risk at most this share of cash. */
  maxRiskOfCash: 0.05,
  maxOpen: 2,
  minTrades: 20,
  minAvgR: 0,
  minProfitFactor: 1.1,
  /** Real trades on the setup before a losing record keeps a lane out. */
  minRecordTrades: 8,
  edge: { minE: -0.05, minEV: 0.05 } as EdgeGate,
  droughtEdge: { minE: -0.15, minEV: 0 } as EdgeGate,
} as const;

/** Small-account trail (see TRAIL for the normal one). */
export const SMALL_TRAIL: TrailParams = { distR: 0.6, lockAtR: 1, lockR: 0.2, tightenAtR: 1.5, tightDistR: 0.4, minStepR: 0.1, breakevenAtR: 0.4 };

export interface SmallSettings {
  mode?: SmallMode;
  /** Your own lot cap; null/undefined = the broker's minimum lot. */
  maxLots?: number | null;
}

export function smallSettingsOf(v: unknown): Required<Pick<SmallSettings, "mode">> & { maxLots: number | null } {
  const s = (v && typeof v === "object" ? v : {}) as SmallSettings;
  const mode: SmallMode = s.mode === "on" || s.mode === "off" ? s.mode : "auto";
  const maxLots = typeof s.maxLots === "number" && s.maxLots > 0 ? s.maxLots : null;
  return { mode, maxLots };
}

/** Whether small account mode applies to this account now. */
export function smallActive(settings: unknown, cash: number | null | undefined): boolean {
  const { mode } = smallSettingsOf(settings);
  if (mode === "on") return true;
  if (mode === "off") return false;
  return typeof cash === "number" && cash > 0 && cash < SMALL_ACCOUNT.autoBelowCash;
}

export interface SmallLaneStats {
  trades?: number;
  avgR?: number;
  profitFactor?: number | null;
  record?: { n: number; avgR: number } | null;
}

const rr = (x: number) => `${x >= 0 ? "+" : ""}${x.toFixed(2)}R`;

/**
 * Whether a lane may trade at the minimum lot in small account mode. stage is the lane's own
 * grade (before LIVE's demo-proof rule). Learning lanes only in a drought.
 */
export function smallLaneQualifies(stage: string, stats: SmallLaneStats | null | undefined, drought = false): { ok: true } | { ok: false; reason: string } {
  const allowed = drought ? ["active", "probation", "learning"] : ["active", "probation"];
  if (!allowed.includes(stage)) return { ok: false, reason: `${stage} lane` };
  const s = stats ?? {};
  const n = s.trades ?? 0;
  if (n < SMALL_ACCOUNT.minTrades) return { ok: false, reason: `${n} backtest trades (needs ${SMALL_ACCOUNT.minTrades})` };
  if (!((s.avgR ?? 0) > SMALL_ACCOUNT.minAvgR)) return { ok: false, reason: `backtest ${rr(s.avgR ?? 0)} a trade (needs it positive)` };
  if (s.profitFactor !== null && s.profitFactor !== undefined && s.profitFactor < SMALL_ACCOUNT.minProfitFactor) {
    return { ok: false, reason: `profit factor ${s.profitFactor.toFixed(2)} (needs ${SMALL_ACCOUNT.minProfitFactor})` };
  }
  const rec = s.record;
  if (rec && rec.n >= SMALL_ACCOUNT.minRecordTrades && rec.avgR < 0) return { ok: false, reason: `its real record loses (${rec.n} trades, ${rr(rec.avgR)} a trade)` };
  return { ok: true };
}

/**
 * The lot for a small-account trade: the broker's minimum (or your cap, rounded down to the
 * lot step, never below the minimum), skipped when it risks more than maxRiskOfCash of cash.
 * riskPerLot = money lost at the stop per 1.00 lot (spread included).
 */
export function smallLots(x: { minLot: number; lotStep: number; maxLots: number | null; riskPerLot: number; cash: number }):
  | { ok: true; lots: number; riskAmount: number; note: string }
  | { ok: false; reason: string } {
  const step = x.lotStep > 0 ? x.lotStep : x.minLot;
  const budget = x.cash * SMALL_ACCOUNT.maxRiskOfCash;
  let lots = x.minLot;
  if (x.maxLots !== null && x.maxLots > x.minLot && x.riskPerLot > 0) {
    // Your cap, but still no more than the cash budget allows.
    const fit = Math.min(x.maxLots, budget / x.riskPerLot);
    lots = Math.max(x.minLot, Math.floor(fit / step + 1e-9) * step);
  }
  lots = Number(lots.toFixed(8));
  const risk = lots * x.riskPerLot;
  if (!(x.riskPerLot > 0) || !(x.cash > 0)) return { ok: false, reason: "Small account: can't size this trade (no stop distance or cash)" };
  if (risk > budget + 1e-9) {
    return { ok: false, reason: `Small account: the minimum ${x.minLot} lot risks ${risk.toFixed(2)} at the stop, over ${SMALL_ACCOUNT.maxRiskOfCash * 100}% of cash (${budget.toFixed(2)})` };
  }
  return { ok: true, lots, riskAmount: risk, note: `small account: ${lots} lot, risks ${risk.toFixed(2)} (${((risk / x.cash) * 100).toFixed(1)}% of cash)` };
}

/**
 * Drought: the previous session (the last full NY / London / Asia window before the
 * current one) ended with no bot entry. lastEntryMs = the newest bot order; prevSessionStartMs =
 * when the previous session opened.
 */
export function inDrought(lastEntryMs: number | null, prevSessionStartMs: number): boolean {
  return lastEntryMs === null || lastEntryMs < prevSessionStartMs;
}

/** "SMA stack ×12, setup edge ×5": the most common block reasons, shortened. */
export function topBlocks(counts: Map<string, number>, n = 3): string {
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map(([k, c]) => `${k} ×${c}`)
    .join(", ");
}

/** A block reason in a few words, for tallies (numbers and symbols stripped). */
export function blockKey(reason: string): string {
  if (/SMA stack/.test(reason)) return "SMA stack against";
  if (/high-probability lanes only/.test(reason)) return "not on aggressive's best-setups list";
  if (/setup edge too weak/.test(reason)) return "setup edge too weak";
  if (/expected value too low/.test(reason)) return "expected value too low";
  if (/full-conviction|partly agrees/.test(reason)) return "market context only partly agrees";
  if (/1H trend|4H trend|trend is/i.test(reason)) return "against the higher-timeframe trend";
  if (/Desk:/.test(reason)) return "another bot holds the other side";
  if (/Already in a position|Max open/i.test(reason)) return "open-trade limit";
  if (/spread/i.test(reason)) return "spread too wide";
  if (/minimum .* lot|budget|Starter size skipped|Small account: the minimum/i.test(reason)) return "minimum lot too big for the cash";
  if (/Chart pattern|chart read/i.test(reason)) return "chart pattern / AI read against";
  if (/stale/i.test(reason)) return "stale signal";
  return reason.replace(/[\d.,%$+-]+/g, "").replace(/\s+/g, " ").trim().slice(0, 50);
}

/** BREAKEVEN / TRAIL are re-exported so callers can show both trails side by side. */
export { BREAKEVEN, TRAIL };
