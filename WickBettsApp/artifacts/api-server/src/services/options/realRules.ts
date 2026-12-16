// Options lanes judged by real (paper) fills with the Futures bot's weights (autotrade/pipeline.ts
// REAL_RULES / applyRealResults): the backtest is a prior worth 10 trades, real trades win out.
// Option stages map onto the Futures ones: paper = probation, proven = active, retired = benched.
// Pure; realRules.test.ts.

import { applyRealResults, realStats, type Stage as FxStage } from "../autotrade/pipeline.js";

type OptStage = "study" | "paper" | "proven" | "retired";
const TO_FX: Record<OptStage, FxStage> = { study: "learning", paper: "probation", proven: "active", retired: "benched" };
const TO_OPT: Partial<Record<FxStage, OptStage>> = { learning: "study", probation: "paper", active: "proven", benched: "retired", retired: "retired" };

export function withRealRules(next: { stage: OptStage; why: string }, trades: Array<{ pnl: number | null; r: number | null }>, backtestAvgR: number | null): { stage: OptStage; why: string } {
  if (next.stage === "study" || next.stage === "retired" || !trades.length) return next;
  const out = applyRealResults({ stage: TO_FX[next.stage], why: next.why }, realStats(trades, trades.length), backtestAvgR);
  return { stage: TO_OPT[out.stage] ?? next.stage, why: out.why };
}
