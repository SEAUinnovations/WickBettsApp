// The strategy pipeline: the bot's built-in playbooks, how each one is
// graded on every symbol, and which ones are allowed to trade. Pure (no DB,
// no network). pipelineRunner.ts feeds it broker history and applies the
// result.
//
// A "lane" is one playbook on one symbol (e.g. S/R+FVG+RSI on Gold, 15m).
// Every few hours each lane is replayed bar by bar over recent history: same
// signal code as live trading, entry at the next bar's open, stop and target
// from the playbook, spread charged. Each simulated trade is scored in R
// (profit ÷ risk). Recent trades count more than old ones, and small samples
// are pulled toward zero, so a lane has to keep earning to keep trading.
//
//   learning  → not enough trades yet to judge; doesn't trade
//   probation → positive edge on a fair sample; trades at half risk (demo only)
//   active    → proven edge; trades at full risk (demo and live)
//   benched   → edge gone or never there; stops trading, keeps being graded

import {
  evaluateEmaCross,
  evaluateSmcConfluence,
  smcParamsFrom,
  smcWarmup,
  type Bar,
  type EmaCrossParams,
  type Side,
  type TradeIdea,
} from "./strategy.js";

// ── Playbooks ────────────────────────────────────────────────────────────────

export interface Playbook {
  key: string;
  name: string;
  type: "smc_confluence" | "ema_cross";
  timeframe: "15m" | "1H";
  /** Used when the idea has no structural target. */
  rewardRiskRatio: number;
  /** Columns for the autotrade_strategies row the runner trades from. */
  ema?: Omit<EmaCrossParams, "direction">;
}

export const PLAYBOOKS: Playbook[] = [
  { key: "smc_15m", name: "S/R + FVG + RSI", type: "smc_confluence", timeframe: "15m", rewardRiskRatio: 2 },
  { key: "smc_1h", name: "S/R + FVG + RSI", type: "smc_confluence", timeframe: "1H", rewardRiskRatio: 2 },
  {
    key: "ema_15m",
    name: "EMA 9/21 trend cross",
    type: "ema_cross",
    timeframe: "15m",
    rewardRiskRatio: 2,
    ema: { fastPeriod: 9, slowPeriod: 21, trendPeriod: 200, atrPeriod: 14, stopAtrMultiple: 1.5, rewardRiskRatio: 2 },
  },
  {
    key: "ema_1h",
    name: "EMA 9/21 trend cross",
    type: "ema_cross",
    timeframe: "1H",
    rewardRiskRatio: 2,
    ema: { fastPeriod: 9, slowPeriod: 21, trendPeriod: 200, atrPeriod: 14, stopAtrMultiple: 1.5, rewardRiskRatio: 2 },
  },
];

export const TF_MS: Record<Playbook["timeframe"], number> = { "15m": 900_000, "1H": 3_600_000 };

export function playbookByKey(key: string): Playbook | null {
  return PLAYBOOKS.find((p) => p.key === key) ?? null;
}

export function evaluatorForPlaybook(pb: Playbook): { evaluate: (bars: Bar[]) => TradeIdea | null; warmup: number; window: number } {
  if (pb.type === "smc_confluence") {
    const p = smcParamsFrom({}, "both");
    const warmup = smcWarmup(p);
    return { evaluate: (b) => evaluateSmcConfluence(b, p), warmup, window: Math.max(400, warmup * 2) };
  }
  const p: EmaCrossParams = { ...pb.ema!, direction: "both" };
  const warmup = Math.max(p.slowPeriod, p.trendPeriod, p.atrPeriod + 1) + 2;
  return { evaluate: (b) => evaluateEmaCross(b, p), warmup, window: Math.max(400, warmup * 2) };
}

// ── Simulation ───────────────────────────────────────────────────────────────

export interface SimTrade {
  t: number;
  side: Side;
  r: number;
  outcome: "target" | "stop" | "timeout";
  bars: number;
}

/**
 * Replays a lane: at each closed bar with no open trade, ask the playbook for
 * a signal; fill at the next bar's open plus half the spread; walk forward
 * until stop or target (stop first when one bar touches both). Yields to the
 * event loop every few hundred bars so the server stays responsive.
 */
export async function simulateLane(
  bars: Bar[],
  pb: Playbook,
  opts: { spread: number; maxHoldBars?: number; yieldEvery?: number; evaluator?: ReturnType<typeof evaluatorForPlaybook> } = { spread: 0 },
): Promise<SimTrade[]> {
  const ev = opts.evaluator ?? evaluatorForPlaybook(pb);
  const out: SimTrade[] = [];
  const maxHold = opts.maxHoldBars ?? 200;
  const yieldEvery = opts.yieldEvery ?? 250;
  let lastSignalBar = -Infinity;
  let i = ev.warmup;
  let steps = 0;
  while (i < bars.length - 1) {
    if (++steps % yieldEvery === 0) await new Promise((r) => setImmediate(r));
    const window = bars.slice(Math.max(0, i + 1 - ev.window), i + 1);
    const idea = ev.evaluate(window);
    if (!idea || idea.barTime <= lastSignalBar || idea.stopDistance <= 0) {
      i++;
      continue;
    }
    lastSignalBar = idea.barTime;
    const dir = idea.side === "buy" ? 1 : -1;
    const entry = bars[i + 1]!.o + (dir * opts.spread) / 2;
    const stop = entry - dir * idea.stopDistance;
    const target = entry + dir * (idea.targetDistance ?? idea.stopDistance * pb.rewardRiskRatio);
    let j = i + 1;
    let exit: number | null = null;
    let outcome: SimTrade["outcome"] = "timeout";
    for (; j < bars.length && j <= i + maxHold; j++) {
      const b = bars[j]!;
      const hitStop = dir === 1 ? b.l <= stop : b.h >= stop;
      const hitTarget = dir === 1 ? b.h >= target : b.l <= target;
      if (hitStop) {
        exit = stop;
        outcome = "stop";
        break;
      }
      if (hitTarget) {
        exit = target;
        outcome = "target";
        break;
      }
    }
    if (exit === null) {
      // Still open at the end of the data: don't count it.
      if (j >= bars.length) break;
      exit = bars[Math.min(j, bars.length - 1)]!.c;
    }
    const r = ((exit - entry) * dir - opts.spread / 2) / idea.stopDistance;
    out.push({ t: bars[i + 1]!.t, side: idea.side, r: Number(r.toFixed(3)), outcome, bars: j - i });
    i = Math.max(i + 1, j);
  }
  return out;
}

// ── Grading ──────────────────────────────────────────────────────────────────

export interface LaneStats {
  trades: number;
  wins: number;
  winRate: number;
  avgR: number;
  profitFactor: number | null;
  /** Recency-weighted expectancy in R, shrunk toward 0 for small samples. */
  score: number;
  /** Effective sample size after recency weighting. */
  weight: number;
  /** Expectancy over the most recent 30 days. */
  recentAvgR: number | null;
  recentTrades: number;
  maxDrawdownR: number;
  lastTradeAt: number | null;
}

export const GRADING = {
  halfLifeDays: 30,
  /** Prior strength: this many zero-R trades are mixed into every lane. */
  shrinkTrades: 10,
  minTrades: 15,
  probationScore: 0.05,
  activeScore: 0.15,
  activeMinTrades: 30,
  activeMinProfitFactor: 1.3,
  /** Bench if the last 30 days lost more than this per trade (with ≥ 5 trades). */
  benchRecentAvgR: -0.25,
} as const;

export function gradeLane(trades: SimTrade[], now: number): LaneStats {
  const n = trades.length;
  const wins = trades.filter((t) => t.r > 0).length;
  const sum = trades.reduce((a, t) => a + t.r, 0);
  const gross = trades.filter((t) => t.r > 0).reduce((a, t) => a + t.r, 0);
  const loss = -trades.filter((t) => t.r < 0).reduce((a, t) => a + t.r, 0);
  const lambda = Math.LN2 / (GRADING.halfLifeDays * 86_400_000);
  let wSum = 0;
  let wr = 0;
  for (const t of trades) {
    const w = Math.exp(-lambda * Math.max(0, now - t.t));
    wSum += w;
    wr += w * t.r;
  }
  const recent = trades.filter((t) => now - t.t <= 30 * 86_400_000);
  let peak = 0;
  let eq = 0;
  let dd = 0;
  for (const t of [...trades].sort((a, b) => a.t - b.t)) {
    eq += t.r;
    peak = Math.max(peak, eq);
    dd = Math.max(dd, peak - eq);
  }
  return {
    trades: n,
    wins,
    winRate: n ? wins / n : 0,
    avgR: n ? sum / n : 0,
    profitFactor: loss > 0 ? gross / loss : gross > 0 ? null : 0,
    score: wr / (wSum + GRADING.shrinkTrades),
    weight: wSum,
    recentAvgR: recent.length ? recent.reduce((a, t) => a + t.r, 0) / recent.length : null,
    recentTrades: recent.length,
    maxDrawdownR: dd,
    lastTradeAt: n ? Math.max(...trades.map((t) => t.t)) : null,
  };
}

export type Stage = "learning" | "probation" | "active" | "benched";

export function stageFor(s: LaneStats): { stage: Stage; why: string } {
  if (s.trades < GRADING.minTrades) return { stage: "learning", why: `${s.trades}/${GRADING.minTrades} trades so far` };
  if (s.recentTrades >= 5 && s.recentAvgR !== null && s.recentAvgR < GRADING.benchRecentAvgR) {
    return { stage: "benched", why: `last 30 days ${s.recentAvgR.toFixed(2)}R per trade` };
  }
  if (s.score < GRADING.probationScore) return { stage: "benched", why: `edge ${s.score.toFixed(2)}R per trade (needs ${GRADING.probationScore})` };
  const pfOk = s.profitFactor === null || s.profitFactor >= GRADING.activeMinProfitFactor;
  if (s.score >= GRADING.activeScore && s.trades >= GRADING.activeMinTrades && pfOk) {
    return { stage: "active", why: `edge ${s.score.toFixed(2)}R per trade over ${s.trades} trades` };
  }
  return { stage: "probation", why: `edge ${s.score.toFixed(2)}R per trade; proving itself at half risk` };
}

/** Risk multiplier per stage; live accounts only trade active lanes. */
export function riskScaleFor(stage: Stage, environment: "demo" | "live"): number {
  if (stage === "active") return 1;
  if (stage === "probation") return environment === "demo" ? 0.5 : 0;
  return 0;
}

/**
 * One lane per symbol trades at a time: when two playbooks on the same
 * symbol both qualify, the higher score wins so they never fight each other.
 */
export function pickPerSymbol<T extends { symbol: string; stage: Stage; score: number; environment: "demo" | "live" }>(lanes: T[]): Set<T> {
  const best = new Map<string, T>();
  for (const l of lanes) {
    if (riskScaleFor(l.stage, l.environment) === 0) continue;
    const cur = best.get(l.symbol);
    if (!cur || l.score > cur.score) best.set(l.symbol, l);
  }
  return new Set(best.values());
}
