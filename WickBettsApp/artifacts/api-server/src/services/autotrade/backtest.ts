// Bar-by-bar backtester for the auto-trader. Pure: the caller passes bars and
// an evaluate() function; this file does no I/O. It reuses the live risk
// manager (checkEntry, sizePosition) so the backtest trades under the same
// rules as the bot.
//
// Fill model (deliberately pessimistic):
//  - Signal on bar i's close, entry at bar i+1's open. Bars are bid prices;
//    buys pay the spread on entry, sells pay it on exit.
//  - If a bar touches both stop and target, the STOP is assumed hit first.
//  - If a bar gaps through the stop, the exit is at that bar's open.
//  - Commission is charged per lot, round turn.
// Differences from live trading, by design:
//  - The daily-loss halt resets each UTC day (live, it waits for you).
//  - Macro and news agents can't be replayed historically, so only the index
//    and calendar agents gate backtest trades.

import { htfTrendGate, htfTrendTimeline } from "./htfTrend.js";
import type { Bar, Side, TradeIdea } from "./strategy.js";
import { checkEntry, sizePosition, type RiskRules } from "./risk.js";
import type { ContextVerdict } from "./context.js";

export interface BacktestConfig {
  bars: Bar[];
  tfMs: number;
  evaluate: (window: Bar[]) => TradeIdea | null;
  /** First bar index the strategy may act on. */
  warmup: number;
  /** Bars passed to evaluate() each step (the live bot fetches the same amount). */
  window: number;
  /** Used when the idea has no targetDistance. */
  rewardRiskRatio: number;
  rules: RiskRules;
  /** Crypto: no weekend block. */
  trades247?: boolean;
  startEquity: number;
  contractSize: number;
  quoteToAccount: number;
  minLot?: number;
  lotStep?: number;
  /** Price units, e.g. 0.00020 or 1.5 index points. */
  spread: number;
  /** Account currency per 1.00 lot, round turn. */
  commissionPerLot: number;
  /** Optional market-context gate as of decision time. */
  context?: (t: number, side: Side) => ContextVerdict | null;
  /** Optional SMA-confluence gate as of decision time (same rule as live). */
  sma?: (t: number, side: Side) => { ok: boolean; reason: string } | null;
  /** Last fraction of the period reported separately as out-of-sample. */
  oosFraction: number;
  /** Skip the never-against-the-HTF-trend rule (htfTrend.ts). Tests only; live always applies it. */
  noHtfTrend?: boolean;
}

export interface BacktestTrade {
  side: Side;
  entryTime: number;
  exitTime: number;
  entry: number;
  exit: number;
  stopLoss: number;
  takeProfit: number;
  lots: number;
  pnl: number;
  /** P&L in multiples of the amount risked. */
  r: number;
  outcome: "target" | "stop" | "end";
  reason: string;
  sizeMultiplier: number;
}

export interface Metrics {
  trades: number;
  wins: number;
  losses: number;
  winRate: number;
  profitFactor: number | null;
  expectancyR: number;
  avgWinR: number;
  avgLossR: number;
  netProfit: number;
  returnPct: number;
  maxDrawdownPct: number;
  maxConsecutiveLosses: number;
}

export interface BenchmarkCheck {
  name: string;
  pass: boolean;
  value: string;
}

export interface BacktestResult {
  from: number;
  to: number;
  oosFrom: number;
  bars: number;
  startEquity: number;
  endEquity: number;
  all: Metrics;
  inSample: Metrics;
  outOfSample: Metrics;
  checks: BenchmarkCheck[];
  /** True when every profitability check passes. */
  pass: boolean;
  winRateTarget: { target: number; actual: number; met: boolean };
  signals: number;
  blocked: Record<string, number>;
  equityCurve: Array<{ t: number; equity: number }>;
  trades: BacktestTrade[];
}

export const BENCHMARK = {
  minOosTrades: 20,
  minProfitFactor: 1.5,
  maxDrawdownPct: 10,
  targetWinRate: 90,
} as const;

interface OpenPos {
  side: Side;
  entryTime: number;
  entry: number;
  sl: number;
  tp: number;
  lots: number;
  risk: number;
  reason: string;
  mult: number;
}

export function runBacktest(cfg: BacktestConfig): BacktestResult {
  const bars = [...cfg.bars].sort((a, b) => a.t - b.t);
  const n = bars.length;
  const trades: BacktestTrade[] = [];
  const blocked: Record<string, number> = {};
  const block = (reason: string) => {
    const key = reason.replace(/\(.*?\)/g, "").replace(/[-+]?\d+(\.\d+)?%?/g, "#").trim();
    blocked[key] = (blocked[key] ?? 0) + 1;
  };
  const curve: Array<{ t: number; equity: number }> = [];

  let equity = cfg.startEquity;
  let day = "";
  let dayStartEquity = equity;
  let tradesToday = 0;
  let signals = 0;
  let pos: OpenPos | null = null;
  const lotValue = cfg.contractSize * cfg.quoteToAccount;

  const close = (p: OpenPos, exit: number, t: number, outcome: BacktestTrade["outcome"]) => {
    const dir = p.side === "buy" ? 1 : -1;
    const pnl = (exit - p.entry) * dir * p.lots * lotValue - cfg.commissionPerLot * p.lots;
    equity += pnl;
    trades.push({
      side: p.side,
      entryTime: p.entryTime,
      exitTime: t,
      entry: p.entry,
      exit,
      stopLoss: p.sl,
      takeProfit: p.tp,
      lots: p.lots,
      pnl,
      r: p.risk > 0 ? pnl / p.risk : 0,
      outcome,
      reason: p.reason,
      sizeMultiplier: p.mult,
    });
    curve.push({ t, equity });
  };

  // Never against the higher-timeframe trend: the same rule the live bots trade by.
  const trendAt = cfg.noHtfTrend ? () => null : htfTrendTimeline(bars, cfg.tfMs);

  const start = Math.max(cfg.warmup, 1);
  for (let i = start; i < n; i++) {
    const bar = bars[i];

    // 1. Manage the open position on this bar.
    if (pos) {
      const p = pos;
      const sp = p.side === "sell" ? cfg.spread : 0; // sells exit at the ask
      const hi = bar.h + sp;
      const lo = bar.l + sp;
      const open = bar.o + sp;
      let exit: [number, BacktestTrade["outcome"]] | null = null;
      if (p.side === "buy") {
        if (open <= p.sl) exit = [open, "stop"];
        else if (lo <= p.sl) exit = [p.sl, "stop"];
        else if (open >= p.tp) exit = [open, "target"];
        else if (hi >= p.tp) exit = [p.tp, "target"];
      } else {
        if (open >= p.sl) exit = [open, "stop"];
        else if (hi >= p.sl) exit = [p.sl, "stop"];
        else if (open <= p.tp) exit = [open, "target"];
        else if (lo <= p.tp) exit = [p.tp, "target"];
      }
      if (exit) {
        close(p, exit[0], bar.t, exit[1]);
        pos = null;
      }
    }

    // 2. Roll the trading day (UTC) at this bar's close.
    const decisionTime = bar.t + cfg.tfMs;
    const d = new Date(decisionTime).toISOString().slice(0, 10);
    if (d !== day) {
      day = d;
      dayStartEquity = equity;
      tradesToday = 0;
    }

    // 3. Look for a new entry (one position at a time; need a next bar to fill).
    if (pos || i >= n - 1) continue;
    const idea = cfg.evaluate(bars.slice(Math.max(0, i - cfg.window + 1), i + 1));
    if (!idea) continue;
    signals++;

    const now = new Date(decisionTime);
    const verdict = checkEntry(
      cfg.rules,
      { equity, dayStartEquity, openPositions: 0, openPositionsOnSymbol: 0, tradesToday, halted: false },
      now,
      { trades247: cfg.trades247 },
    );
    if (!verdict.ok) {
      block(verdict.reason);
      continue;
    }
    const ctx = cfg.context?.(decisionTime, idea.side) ?? null;
    if (ctx && !ctx.ok) {
      block(ctx.reason);
      continue;
    }
    const smaV = cfg.sma?.(decisionTime, idea.side) ?? null;
    if (smaV && !smaV.ok) {
      block("SMA confluence against the trade");
      continue;
    }
    const trend = trendAt(decisionTime);
    if (trend && !htfTrendGate(trend, idea.side).ok) {
      block(idea.side === "buy" ? "Long against the higher-timeframe downtrend" : "Short against the higher-timeframe uptrend");
      continue;
    }
    const mult = ctx?.sizeMultiplier ?? 1;

    const next = bars[i + 1];
    const entry = idea.side === "buy" ? next.o + cfg.spread : next.o;
    const tgt = idea.targetDistance ?? idea.stopDistance * cfg.rewardRiskRatio;
    const sl = idea.side === "buy" ? entry - idea.stopDistance : entry + idea.stopDistance;
    const tp = idea.side === "buy" ? entry + tgt : entry - tgt;
    const sizing = sizePosition({
      equity,
      riskPerTradePct: cfg.rules.riskPerTradePct * mult,
      stopDistance: idea.stopDistance,
      contractSize: cfg.contractSize,
      quoteToAccount: cfg.quoteToAccount,
      maxLotsPerOrder: cfg.rules.maxLotsPerOrder,
      minLot: cfg.minLot,
      lotStep: cfg.lotStep,
    });
    if (!sizing.ok) {
      block(sizing.reason.startsWith("Minimum") ? "Minimum lot over risk budget" : sizing.reason);
      continue;
    }
    pos = {
      side: idea.side,
      entryTime: next.t,
      entry,
      sl,
      tp,
      lots: sizing.lots,
      risk: sizing.riskAmount,
      reason: idea.reason,
      mult,
    };
    tradesToday++;
  }
  if (pos) close(pos, bars[n - 1].c + (pos.side === "sell" ? cfg.spread : 0), bars[n - 1].t, "end");

  const from = bars[Math.min(start, n - 1)]?.t ?? 0;
  const to = bars[n - 1]?.t ?? 0;
  const oosFrom = to - (to - from) * cfg.oosFraction;
  const isTrades = trades.filter((t) => t.entryTime < oosFrom);
  const oosTrades = trades.filter((t) => t.entryTime >= oosFrom);
  const equityAtOos = cfg.startEquity + isTrades.reduce((s, t) => s + t.pnl, 0);

  const all = computeMetrics(trades, cfg.startEquity);
  const inSample = computeMetrics(isTrades, cfg.startEquity);
  const outOfSample = computeMetrics(oosTrades, equityAtOos);

  const checks: BenchmarkCheck[] = [
    { name: `≥ ${BENCHMARK.minOosTrades} out-of-sample trades`, pass: outOfSample.trades >= BENCHMARK.minOosTrades, value: String(outOfSample.trades) },
    {
      name: `Out-of-sample profit factor ≥ ${BENCHMARK.minProfitFactor}`,
      pass: (outOfSample.profitFactor ?? 0) >= BENCHMARK.minProfitFactor,
      value: outOfSample.profitFactor === null ? "n/a" : outOfSample.profitFactor.toFixed(2),
    },
    { name: "Out-of-sample expectancy > 0", pass: outOfSample.expectancyR > 0, value: `${outOfSample.expectancyR.toFixed(2)}R` },
    { name: `Max drawdown ≤ ${BENCHMARK.maxDrawdownPct}%`, pass: all.maxDrawdownPct <= BENCHMARK.maxDrawdownPct, value: `${all.maxDrawdownPct.toFixed(1)}%` },
  ];

  return {
    from,
    to,
    oosFrom,
    bars: n,
    startEquity: cfg.startEquity,
    endEquity: equity,
    all,
    inSample,
    outOfSample,
    checks,
    pass: checks.every((c) => c.pass),
    winRateTarget: { target: BENCHMARK.targetWinRate, actual: all.winRate, met: all.winRate >= BENCHMARK.targetWinRate },
    signals,
    blocked,
    equityCurve: downsample(curve, 200),
    trades: trades.slice(-200),
  };
}

export function computeMetrics(trades: BacktestTrade[], startEquity: number): Metrics {
  const wins = trades.filter((t) => t.pnl > 0);
  const losses = trades.filter((t) => t.pnl <= 0);
  const grossWin = wins.reduce((s, t) => s + t.pnl, 0);
  const grossLoss = -losses.reduce((s, t) => s + t.pnl, 0);
  const net = grossWin - grossLoss;

  let eq = startEquity;
  let peak = startEquity;
  let maxDd = 0;
  let streak = 0;
  let maxStreak = 0;
  for (const t of trades) {
    eq += t.pnl;
    peak = Math.max(peak, eq);
    if (peak > 0) maxDd = Math.max(maxDd, ((peak - eq) / peak) * 100);
    streak = t.pnl <= 0 ? streak + 1 : 0;
    maxStreak = Math.max(maxStreak, streak);
  }
  const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
  return {
    trades: trades.length,
    wins: wins.length,
    losses: losses.length,
    winRate: trades.length ? (wins.length / trades.length) * 100 : 0,
    profitFactor: grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? Infinity : null,
    expectancyR: mean(trades.map((t) => t.r)),
    avgWinR: mean(wins.map((t) => t.r)),
    avgLossR: mean(losses.map((t) => t.r)),
    netProfit: net,
    returnPct: startEquity > 0 ? (net / startEquity) * 100 : 0,
    maxDrawdownPct: maxDd,
    maxConsecutiveLosses: maxStreak,
  };
}

function downsample<T>(xs: T[], max: number): T[] {
  if (xs.length <= max) return xs;
  const step = xs.length / max;
  const out: T[] = [];
  for (let k = 0; k < max; k++) out.push(xs[Math.floor(k * step)]);
  out[out.length - 1] = xs[xs.length - 1];
  return out;
}
