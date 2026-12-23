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

import { KEY_REVERSAL_EVALUATOR, LEVEL_REVERSAL_EVALUATOR } from "./levelReversal.js";
import { scalpEvaluator, scalpSpreadCheck, trendPullbackEvaluator } from "./scalp.js";
import { smaEntryEvaluator } from "./smaEntry.js";
import { SMA_BOUNCE_SPECS, smaBounceEvaluator } from "./smaBounce.js";
import { sessionRetestEvaluator } from "./sessionLevels.js";
import { CANDLE_EVALUATOR, LIQUIDITY_GRAB_EVALUATOR } from "./candles.js";
import { bestMix, confluenceStats, type ConfluenceKey, type ConfluenceStat, type MixStat, type Tags } from "./confluence.js";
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
import { MTF_DEFAULTS, aggregate, detectThesis, ltfEntry, type Thesis } from "./patterns.js";
import { ORB_DEFAULTS, evaluateOrbRetest } from "./orb.js";
import { gapFillEvaluator, gapGoEvaluator } from "./gap.js";
import { withProfileSymbol } from "./rangeProfile.js";
import { INDEX_SYMBOLS, type CanonSymbol } from "./symbols.js";
import { trailStop, type TrailParams } from "./trailing.js";

// ── Playbooks ────────────────────────────────────────────────────────────────

export interface Playbook {
  key: string;
  name: string;
  type: "smc_confluence" | "ema_cross" | "mtf_pattern" | "orb_retest" | "candle_confluence" | "scalp" | "level_reversal" | "gap_fill" | "gap_go" | "liquidity_grab" | "key_reversal" | "trend_pullback" | "sma_entry" | "sma_bounce" | "session_retest";
  /** Only these markets get the lane (default: every market). */
  symbols?: CanonSymbol[];
  /** Timeframe the runner trades on (the entry timeframe for mtf_pattern). */
  timeframe: "5m" | "15m" | "1H";
  /** mtf_pattern: timeframe the chart-pattern thesis comes from. */
  thesisTf?: "15m" | "30m" | "1H" | "4H";
  /** orb_retest / ORB entries: opening-range length in minutes. */
  orbMinutes?: 15 | 60;
  /** mtf_pattern: 5m entry trigger. "bos" = break of structure, "orb" = opening-range break & retest. */
  entry?: "bos" | "orb";
  /** Used when the idea has no structural target. */
  rewardRiskRatio: number;
  /** Columns for the autotrade_strategies row the runner trades from. */
  ema?: Omit<EmaCrossParams, "direction">;
}

export const PLAYBOOKS: Playbook[] = [
  // Higher-timeframe pattern thesis, 5m price-action entry (patterns.ts).
  { key: "pattern_15m", name: "15m pattern → 5m entry", type: "mtf_pattern", timeframe: "5m", thesisTf: "15m", rewardRiskRatio: 2 },
  { key: "pattern_30m", name: "30m pattern → 5m entry", type: "mtf_pattern", timeframe: "5m", thesisTf: "30m", rewardRiskRatio: 2 },
  { key: "pattern_1h", name: "1H pattern → 5m entry", type: "mtf_pattern", timeframe: "5m", thesisTf: "1H", rewardRiskRatio: 2 },
  { key: "pattern_4h", name: "4H pattern → 5m entry", type: "mtf_pattern", timeframe: "5m", thesisTf: "4H", rewardRiskRatio: 2 },
  // Opening range break & retest (orb.ts), alone and as the entry for a 1H pattern thesis.
  // Opening range = the first 15 minutes or the first hour of the session.
  { key: "orb_15m", name: "15m opening range break & retest", type: "orb_retest", timeframe: "5m", orbMinutes: 15, rewardRiskRatio: 2 },
  { key: "orb_1h", name: "1H opening range break & retest", type: "orb_retest", timeframe: "5m", orbMinutes: 60, rewardRiskRatio: 2 },
  { key: "pattern_1h_orb", name: "1H pattern + 15m ORB retest", type: "mtf_pattern", timeframe: "5m", thesisTf: "1H", entry: "orb", orbMinutes: 15, rewardRiskRatio: 2 },
  // Candlestick patterns read in context (candles.ts): at a key level, after the move they reverse, confirmed.
  { key: "candles_5m", name: "Candles at key levels", type: "candle_confluence", timeframe: "5m", rewardRiskRatio: 2 },
  { key: "candles_15m", name: "Candles at key levels", type: "candle_confluence", timeframe: "15m", rewardRiskRatio: 2 },
  { key: "candles_1h", name: "Candles at key levels", type: "candle_confluence", timeframe: "1H", rewardRiskRatio: 2 },
  // Liquidity grabs (candles.ts readSweepAt): a long wick runs resting stops past a swing high / low
  // and closes back inside; enter on that close, stop past the wick (owner, Dec 16: prioritise these).
  { key: "sweep_5m", name: "Liquidity grab reversal", type: "liquidity_grab", timeframe: "5m", rewardRiskRatio: 2 },
  { key: "sweep_15m", name: "Liquidity grab reversal", type: "liquidity_grab", timeframe: "15m", rewardRiskRatio: 2 },
  { key: "smc_15m", name: "S/R + FVG + RSI", type: "smc_confluence", timeframe: "15m", rewardRiskRatio: 2 },
  { key: "smc_1h", name: "S/R + FVG + RSI", type: "smc_confluence", timeframe: "1H", rewardRiskRatio: 2 },
  // 5m trend-pullback scalp in each market's busiest hours (scalp.ts): tight stop, 1.2R target.
  { key: "scalp_5m", name: "Trend pullback scalp", type: "scalp", timeframe: "5m", rewardRiskRatio: 1.2 },
  // The same trend pullback for 1:2 in every session, Asia and London included (scalp.ts PULLBACK).
  { key: "pullback_5m", name: "Trend pullback 1:2", type: "trend_pullback", timeframe: "5m", rewardRiskRatio: 2 },
  { key: "pullback_15m", name: "Trend pullback 1:2", type: "trend_pullback", timeframe: "15m", rewardRiskRatio: 2 },
  // Entry agent (smaEntry.ts, owner Dec 17): pullbacks to the 20 / 50 SMA, and rejections from them, in the trend.
  { key: "sma_entry_5m", name: "20/50 SMA pullback entry", type: "sma_entry", timeframe: "5m", rewardRiskRatio: 2 },
  { key: "sma_entry_15m", name: "20/50 SMA pullback entry", type: "sma_entry", timeframe: "15m", rewardRiskRatio: 2 },
  // SMA bounces and rejections (smaBounce.ts, owner Dec 17): the longer the average, the longer the hold.
  { key: "sma20_bounce_15m", name: "20 SMA bounce / rejection", type: "sma_bounce", timeframe: "15m", rewardRiskRatio: 2 },
  { key: "sma50_bounce_1h", name: "50 SMA bounce / rejection", type: "sma_bounce", timeframe: "1H", rewardRiskRatio: 3 },
  { key: "sma100_bounce_4h", name: "100 SMA (4H) bounce / rejection", type: "sma_bounce", timeframe: "1H", rewardRiskRatio: 4 },
  // Session levels (sessionLevels.ts): Asia / London / New York highs, lows, opens and closes, broken and retested.
  { key: "session_retest_5m", name: "Session level break & retest", type: "session_retest", timeframe: "5m", rewardRiskRatio: 2 },
  { key: "session_retest_15m", name: "Session level break & retest", type: "session_retest", timeframe: "15m", rewardRiskRatio: 2 },
  // The owner's own most frequent hand trade (manualStudy.ts): a key-level reversal in the Asia session (levelReversal.ts).
  { key: "asia_reversal_5m", name: "Asia level reversal (owner's setup)", type: "level_reversal", timeframe: "5m", rewardRiskRatio: 3 },
  // The same reversal in every session, long or short (levelReversal.ts anySession).
  { key: "reversal_5m", name: "Key-level reversal", type: "key_reversal", timeframe: "5m", rewardRiskRatio: 3 },
  { key: "reversal_15m", name: "Key-level reversal", type: "key_reversal", timeframe: "15m", rewardRiskRatio: 3 },
  // New York opening gaps on the indices (gap.ts): fade a failing gap to the prior close, or ride one that holds.
  { key: "gap_fill_5m", name: "Gap fill", type: "gap_fill", timeframe: "5m", rewardRiskRatio: 2, symbols: INDEX_SYMBOLS },
  { key: "gap_go_5m", name: "Gap & go", type: "gap_go", timeframe: "5m", rewardRiskRatio: 2, symbols: INDEX_SYMBOLS },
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

export const TF_MS: Record<"5m" | "15m" | "30m" | "1H" | "4H", number> = { "5m": 300_000, "15m": 900_000, "30m": 1_800_000, "1H": 3_600_000, "4H": 14_400_000 };

export function playbookByKey(key: string): Playbook | null {
  return PLAYBOOKS.find((p) => p.key === key) ?? null;
}

export function evaluatorForPlaybook(pb: Playbook, symbol = ""): { evaluate: (bars: Bar[]) => TradeIdea | null; warmup: number; window: number } {
  const ev = evaluatorForPlaybookRaw(pb, symbol);
  // Key levels include the market's month / week volume profiles (rangeProfile.ts).
  return { ...ev, evaluate: (b) => withProfileSymbol(symbol || null, () => ev.evaluate(b)) };
}

function evaluatorForPlaybookRaw(pb: Playbook, symbol = ""): { evaluate: (bars: Bar[]) => TradeIdea | null; warmup: number; window: number } {
  if (pb.type === "mtf_pattern") throw new Error("mtf_pattern lanes use simulateMtfLane");
  if (pb.type === "orb_retest") {
    const p = orbParams(pb.orbMinutes);
    return { evaluate: (b) => evaluateOrbRetest(b, symbol, p), warmup: 60, window: 150 };
  }
  if (pb.type === "candle_confluence") return CANDLE_EVALUATOR;
  if (pb.type === "liquidity_grab") return LIQUIDITY_GRAB_EVALUATOR;
  if (pb.type === "scalp") return scalpEvaluator(symbol);
  if (pb.type === "trend_pullback") return trendPullbackEvaluator(symbol);
  if (pb.type === "sma_entry") return smaEntryEvaluator(pb.rewardRiskRatio);
  if (pb.type === "sma_bounce") return smaBounceEvaluator(SMA_BOUNCE_SPECS[pb.key as keyof typeof SMA_BOUNCE_SPECS], TF_MS[pb.timeframe]);
  if (pb.type === "session_retest") return sessionRetestEvaluator(TF_MS[pb.timeframe], pb.rewardRiskRatio);
  if (pb.type === "level_reversal") return LEVEL_REVERSAL_EVALUATOR;
  if (pb.type === "key_reversal") return KEY_REVERSAL_EVALUATOR;
  if (pb.type === "gap_fill") return gapFillEvaluator(symbol);
  if (pb.type === "gap_go") return gapGoEvaluator(symbol);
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
  outcome: "target" | "stop" | "trail" | "timeout";
  bars: number;
  /** The same entry managed with WalkOpts.altTrail, in R (the trail study). */
  altR?: number;
  /** What each confluence said at entry (see confluence.ts). */
  tags?: Tags;
}

/** Tags a backtest entry from the bars up to the signal bar. */
export type Tagger = (window: Bar[], idea: TradeIdea) => Tags;

/**
 * Replays a lane: at each closed bar with no open trade, ask the playbook for
 * a signal; fill at the next bar's open plus half the spread; walk forward
 * until stop or target (stop first when one bar touches both). Yields to the
 * event loop every few hundred bars so the server stays responsive.
 */
export async function simulateLane(
  bars: Bar[],
  pb: Playbook,
  opts: { spread: number; maxHoldBars?: number; yieldEvery?: number; evaluator?: ReturnType<typeof evaluatorForPlaybook>; symbol?: string; tag?: Tagger } & WalkOpts = { spread: 0 },
): Promise<SimTrade[]> {
  const ev = opts.evaluator ?? evaluatorForPlaybook(pb, opts.symbol);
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
    // Scalps are only taken when the spread allows them, in backtests as live.
    if (pb.type === "scalp" && !scalpSpreadCheck({ spread: opts.spread, stopDistance: idea.stopDistance, targetDistance: idea.targetDistance ?? idea.stopDistance * pb.rewardRiskRatio }).ok) {
      i++;
      continue;
    }
    lastSignalBar = idea.barTime;
    const w = walkTrade(bars, i, idea, pb.rewardRiskRatio, opts.spread, maxHold, opts);
    if (!w) break;
    out.push(opts.tag ? { ...w.trade, tags: opts.tag(window, idea) } : w.trade);
    i = Math.max(i + 1, w.exitIndex);
  }
  return out;
}

/**
 * Prop-firm replay options (propfirm/lanes.ts):
 *   fixedRR      target always at stop × fixedRR (1:2, 1:3, 1:4 lanes), ignoring structural targets
 *   noTargetOnFillBar  the fill bar can't take profit (the prop bot holds ≥ 2 minutes); its stop still counts
 */
export interface WalkOpts {
  fixedRR?: number;
  noTargetOnFillBar?: boolean;
  /** Trail settings for this walk (TRAIL when absent). */
  trail?: TrailParams;
  /** Also walk every entry with these trail settings and record it as altR. */
  altTrail?: TrailParams;
}

/** Every backtested entry under today's trail and under the alternative, side by side. */
export function trailStudy(trades: SimTrade[]): { n: number; now: number; alt: number; diff: number; t: number | null } | null {
  const x = trades.filter((t) => typeof t.altR === "number");
  const n = x.length;
  if (!n) return null;
  const mean = (a: number[]) => a.reduce((s, v) => s + v, 0) / a.length;
  const d = x.map((t) => t.altR! - t.r);
  const m = mean(d);
  const sd = n > 1 ? Math.sqrt(d.reduce((s, v) => s + (v - m) ** 2, 0) / (n - 1)) : 0;
  return { n, now: mean(x.map((t) => t.r)), alt: mean(x.map((t) => t.altR!)), diff: m, t: sd > 0 ? m / (sd / Math.sqrt(n)) : null };
}

/** Fills at bar i+1's open and walks forward to stop / target / timeout. Null if still open at the end. */
function walkTrade(bars: Bar[], i: number, idea: TradeIdea, rr: number, spread: number, maxHold: number, w: WalkOpts = {}): { trade: SimTrade; exitIndex: number } | null {
  const dir = idea.side === "buy" ? 1 : -1;
  const entry = bars[i + 1]!.o + (dir * spread) / 2;
  let stop = entry - dir * idea.stopDistance;
  const target = entry + dir * (w.fixedRR ? idea.stopDistance * w.fixedRR : (idea.targetDistance ?? idea.stopDistance * rr));
  let best = entry;
  let trailed = false;
  let j = i + 1;
  let exit: number | null = null;
  let outcome: SimTrade["outcome"] = "timeout";
  for (; j < bars.length && j <= i + maxHold; j++) {
    const b = bars[j]!;
    if (dir === 1 ? b.l <= stop : b.h >= stop) {
      exit = stop;
      outcome = trailed ? "trail" : "stop";
      break;
    }
    if ((dir === 1 ? b.h >= target : b.l <= target) && !(w.noTargetOnFillBar && j === i + 1)) {
      exit = target;
      outcome = "target";
      break;
    }
    // Trail after the bar closes, like the live bot (it checks once a minute).
    best = dir === 1 ? Math.max(best, b.h) : Math.min(best, b.l);
    const next = trailStop(idea.side, entry, idea.stopDistance, best, stop, Math.abs(target - entry), w.trail);
    if (next !== null) {
      stop = next;
      trailed = true;
    }
  }
  if (exit === null) {
    if (j >= bars.length) return null;
    exit = bars[j]!.c;
  }
  const r = ((exit - entry) * dir - spread / 2) / idea.stopDistance;
  const alt = w.altTrail ? walkTrade(bars, i, idea, rr, spread, maxHold, { ...w, trail: w.altTrail, altTrail: undefined }) : null;
  return { trade: { t: bars[i + 1]!.t, side: idea.side, r: Number(r.toFixed(3)), outcome, bars: j - i, ...(alt ? { altR: alt.trade.r } : {}) }, exitIndex: j };
}

/**
 * Replays an mtf_pattern lane on entry-timeframe bars: the thesis timeframe
 * is built from the same bars, the thesis is re-detected at every thesis-bar
 * close (using only bars closed by then), and 5m entries are checked bar by bar.
 */
export async function simulateMtfLane(ltf: Bar[], pb: Playbook, opts: { spread: number; maxHoldBars?: number; symbol?: string; tag?: Tagger } & WalkOpts = { spread: 0 }): Promise<SimTrade[]> {
  const ltfMs = TF_MS[pb.timeframe];
  const htfMs = TF_MS[pb.thesisTf ?? "1H"];
  const htfAll = aggregate(ltf, htfMs);
  const out: SimTrade[] = [];
  const maxHold = opts.maxHoldBars ?? 600;
  let thesis: Thesis | null = null;
  let hIdx = 0; // number of thesis bars closed so far
  let lastSignalBar = -Infinity;
  const played = new Set<number>();
  let steps = 0;
  for (let i = 60; i < ltf.length - 1; i++) {
    if (++steps % 500 === 0) await new Promise((r) => setImmediate(r));
    const closeT = ltf[i]!.t + ltfMs;
    let changed = false;
    while (hIdx < htfAll.length && htfAll[hIdx]!.t + htfMs <= closeT) {
      hIdx++;
      changed = true;
    }
    if (changed) thesis = detectThesis(htfAll.slice(Math.max(0, hIdx - 300), hIdx), htfMs, MTF_DEFAULTS);
    if (!thesis || ltf[i]!.t >= thesis.expiresAt || played.has(thesis.confirmedAt)) continue;
    const win = ltf.slice(Math.max(0, i - 199), i + 1);
    const idea = mtfEntry(thesis, win, pb.entry ?? "bos", opts.symbol ?? "", pb.orbMinutes);
    if (!idea || idea.barTime <= lastSignalBar) continue;
    lastSignalBar = idea.barTime;
    const w = walkTrade(ltf, i, idea, pb.rewardRiskRatio, opts.spread, maxHold, opts);
    if (!w) break;
    out.push(opts.tag ? { ...w.trade, tags: opts.tag(win, idea) } : w.trade);
    // One trade per thesis: the pattern has been played.
    played.add(thesis.confirmedAt);
    i = Math.max(i, w.exitIndex);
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
  /** Per-confluence split: which ones are proven to help on this lane. */
  confluence?: Partial<Record<ConfluenceKey, ConfluenceStat>>;
  /**
   * Set when a combination of confluences proved better than the lane alone
   * (confluence.ts bestMix): the stats above are then the mixed strategy's, and
   * the lane only trades when every confluence in the mix agrees.
   */
  mix?: MixStat & { base: { trades: number; winRate: number; avgR: number; profitFactor: number | null } };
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
  /** Active needs the last 30 days no worse than this per trade (with ≥ 5 trades). */
  benchRecentAvgR: -0.25,
  /**
   * A win rate under this only benches a lane that doesn't pay for its losses
   * (avg R ≤ 0). Owner, Dec 16: a 23–44% setup with big winners is a real edge;
   * it's judged on expectancy, and LIVE asks a human before its trades (tradeApprovals.ts).
   */
  minWinRate: 0.3,
  /** Below this nothing qualifies: too few winners to trust the average. */
  hardMinWinRate: 0.15,
  /** …unless the backtest still loses more than this per trade after costs. */
  floorAvgR: -0.2,
  /** Bump when the rules change so every account is re-graded on the next tick. */
  version: 12,
  /**
   * Bump when backtest trades get new confluence tags or the backtest rules change (9 → never
   * against the 1H / 4H trend, htfTrend.ts; 8 → price action and the
   * setup edge, setupScore.ts): settled lanes tagged before are backtested once more
   * so every lane learns the new reads.
   */
  tagsVersion: 3,
} as const;

/**
 * A lane whose backtest wins at least 40% over 90–365 days of history is
 * settled: it isn't backtested again (saves broker history calls). Its stage
 * still moves with its real trades, and real losses can still bench it.
 */
export const SETTLE = { minWinRate: 0.4, minDays: 90, maxDays: 365 } as const;

export function isSettled(stats: LaneStats | null | undefined, historyDays: number): boolean {
  if (!stats) return false;
  return (
    historyDays >= SETTLE.minDays &&
    historyDays <= SETTLE.maxDays &&
    stats.trades >= GRADING.minTrades &&
    stats.winRate >= SETTLE.minWinRate
  );
}

/**
 * Grades a lane's backtest. If a confluence mix (bestMix) proves better on trades
 * it never saw, the lane is graded as the mixed strategy: the trades where the
 * whole mix agreed.
 */
export function gradeLane(trades: SimTrade[], now: number): LaneStats {
  const base = gradeTrades(trades, now);
  const mix = bestMix(trades);
  if (!mix) return base;
  const mixed = gradeTrades(trades.filter((t) => mix.keys.every((k) => t.tags?.[k] === true)), now);
  // Only if the mixed strategy also grades better (score blends size and recency).
  if (mixed.score <= base.score) return base;
  return { ...mixed, confluence: base.confluence, mix: { ...mix, base: { trades: base.trades, winRate: base.winRate, avgR: base.avgR, profitFactor: base.profitFactor } } };
}

function gradeTrades(trades: SimTrade[], now: number): LaneStats {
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
    ...(trades.some((t) => t.tags) ? { confluence: confluenceStats(trades) } : {}),
  };
}

/** retired = benched for good: switched off, hidden, never backtested again. */
export type Stage = "learning" | "probation" | "active" | "benched" | "retired";

export function stageFor(s: LaneStats): { stage: Stage; why: string } {
  const win = `${Math.round(s.winRate * 100)}% wins`;
  if (s.trades < GRADING.minTrades) return { stage: "learning", why: `backtest has ${s.trades}/${GRADING.minTrades} trades; not enough to judge` };
  if (s.winRate < GRADING.hardMinWinRate) return { stage: "benched", why: `backtest ${win} (needs ${GRADING.hardMinWinRate * 100}% at least)` };
  if (s.winRate < GRADING.minWinRate && s.avgR <= 0) return { stage: "benched", why: `backtest ${win} and the winners don't pay for the losers (${s.avgR.toFixed(2)}R a trade)` };
  if (s.avgR < GRADING.floorAvgR) return { stage: "benched", why: `backtest ${win} but loses ${s.avgR.toFixed(2)}R per trade after costs` };
  const pfOk = s.profitFactor === null || s.profitFactor >= GRADING.activeMinProfitFactor;
  const recentOk = !(s.recentTrades >= 5 && s.recentAvgR !== null && s.recentAvgR < GRADING.benchRecentAvgR);
  if (s.score >= GRADING.activeScore && s.trades >= GRADING.activeMinTrades && pfOk && recentOk) {
    return { stage: "active", why: `backtest ${win}, edge ${s.score.toFixed(2)}R per trade over ${s.trades} simulated trades` };
  }
  return { stage: "probation", why: `backtest ${win}, ${s.avgR >= 0 ? "+" : ""}${s.avgR.toFixed(2)}R avg; trading at half risk to prove it with real trades` };
}

/** Risk multiplier per stage; live accounts only trade active lanes. */
export function riskScaleFor(stage: Stage, environment: "demo" | "live", probation: { demo: number; live: number } = { demo: 0, live: 0 }): number {
  if (stage === "active") return 1;
  if (stage === "probation") return probation[environment];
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

/**
 * 5m entry for a pattern thesis. "orb": the opening-range break & retest must
 * go the thesis's way; the target is the pattern's measured move when that
 * gives at least 2R, otherwise the ORB target.
 */
/** ORB settings for a 15-minute or 1-hour opening range (signals within 4 h / 5 h). */
export function orbParams(minutes: number | undefined) {
  const m = minutes === 60 ? 60 : 15;
  return { ...ORB_DEFAULTS, rangeMinutes: m, windowMinutes: m === 60 ? 300 : 240 };
}

export function mtfEntry(thesis: Thesis, ltf: Bar[], entry: "bos" | "orb", symbol: string, orbMinutes?: number): TradeIdea | null {
  if (entry === "bos") return ltfEntry(thesis, ltf, MTF_DEFAULTS);
  const last = ltf[ltf.length - 1];
  if (!last || last.t <= thesis.confirmedAt || last.t >= thesis.expiresAt) return null;
  const orb = evaluateOrbRetest(ltf, symbol, orbParams(orbMinutes));
  if (!orb || orb.side !== thesis.side) return null;
  const toTarget = (thesis.side === "buy" ? 1 : -1) * (thesis.target - orb.referencePrice);
  return {
    ...orb,
    targetDistance: toTarget >= 2 * orb.stopDistance ? toTarget : orb.targetDistance,
    reason: `${orb.reason}, in line with the ${thesis.kind.replace(/_/g, " ")} thesis`,
  };
}

// ── Real (demo/live) trades ──────────────────────────────────────────────────

export interface RealStats {
  /** Orders the bot actually placed for this lane. */
  taken: number;
  closed: number;
  wins: number;
  pnl: number;
  avgR: number | null;
  /** Trades with a known R (stop distance). */
  rCount?: number;
  /** Average R of the most recent REAL_RULES.recentN trades with a known R. */
  recentAvgR?: number | null;
  recentCount?: number;
  /** Average winning and losing trade in R (losses as a positive number), over trades with a known R. */
  avgWinR?: number | null;
  avgLossR?: number | null;
  winsR?: number;
}

/** Real trades, oldest first (recent results are the tail). */
export function realStats(trades: Array<{ pnl: number | null; r: number | null }>, taken: number): RealStats {
  const rs = trades.map((t) => t.r).filter((r): r is number => r !== null && Number.isFinite(r));
  const recent = rs.slice(-REAL_RULES.recentN);
  const avg = (a: number[]) => (a.length ? Number((a.reduce((x, y) => x + y, 0) / a.length).toFixed(3)) : null);
  return {
    taken,
    closed: trades.length,
    wins: trades.filter((t) => (t.pnl ?? t.r ?? 0) > 0).length,
    pnl: Number(trades.reduce((a, t) => a + (t.pnl ?? 0), 0).toFixed(2)),
    avgR: avg(rs),
    rCount: rs.length,
    recentAvgR: avg(recent),
    recentCount: recent.length,
    avgWinR: avg(rs.filter((r) => r > 0)),
    avgLossR: avg(rs.filter((r) => r < 0).map((r) => -r)),
    winsR: rs.filter((r) => r > 0).length,
  };
}

/**
 * Consistency ratio (owner, Dec 16): how much more often a lane wins than it needs
 * to, given what its winners and losers pay.
 *   break-even win rate = avg loss / (avg win + avg loss)
 *   ratio               = actual win rate / break-even win rate
 * 1.0 is break-even; 1.25 means winning 25% more often than needed. A 25%-win lane
 * whose winners are 4× its losers (break-even 20%) scores 1.25, the same as a 60%-win
 * 1:1 lane (break-even 50%) scores 1.2, so low-probability, high-payoff setups are
 * judged fairly. No losses yet → Infinity; no wins → 0; no R data → null.
 */
export function consistencyRatio(s: Pick<RealStats, "avgWinR" | "avgLossR" | "winsR" | "rCount">): number | null {
  const n = s.rCount ?? 0;
  if (!n) return null;
  const wins = s.winsR ?? 0;
  if (!wins) return 0;
  if (!s.avgLossR) return Infinity;
  const breakEven = s.avgLossR / ((s.avgWinR ?? 0) + s.avgLossR);
  return wins / n / breakEven;
}

/**
 * How real trades move a lane (the learning loop). The real average R is shrunk
 * toward the lane's backtest average (worth priorTrades trades), so a few lucky
 * or unlucky trades don't swing it, and enough real trades always win out.
 *   shrunk < −0.08R (or raw avg < −0.25R)       → benched: the edge isn't real
 *   last 15 trades average < −0.40R              → benched: stopped working lately
 *   active, shrunk < 0                           → probation: edge gone, half size / off live
 *   probation, 15+ real trades, shrunk ≥ +0.15R  → active: proven with real trades
 */
export const REAL_RULES = {
  minClosed: 8,
  benchAvgR: -0.25,
  priorTrades: 10,
  benchShrunk: -0.08,
  demoteShrunk: 0,
  promoteMinClosed: 15,
  promoteShrunk: 0.15,
  recentN: 15,
  recentBenchAvgR: -0.4,
} as const;

export function shrunkR(real: RealStats, backtestAvgR: number | null | undefined): number | null {
  if (real.avgR === null) return null;
  const n = real.rCount ?? real.closed;
  const prior = Math.max(-0.5, Math.min(0.5, backtestAvgR ?? 0));
  return (real.avgR * n + prior * REAL_RULES.priorTrades) / (n + REAL_RULES.priorTrades);
}

/**
 * Proof a demo must show before a LIVE account may trade a lane on a market that
 * needs it (symbols.DEMO_PROOF_SYMBOLS, e.g. the FX majors): real demo trades on
 * the same playbook and market, enough of them, and making money.
 */
/**
 * What LIVE needs from a lane's real DEMO trades (owner, Dec 16): consistent and
 * profitable, over at least minTrades closed trades (Dec 22). Consistent = the consistency ratio above
 * (payoff-adjusted, so low win-rate / high-payoff setups qualify); profitable =
 * positive average R, profit factor in R and money made. A few winners at least,
 * so one lucky trade can't pass it.
 */
export const DEMO_PROOF = { minRatio: 1.15, minProfitFactor: 1.2, minWins: 3, minTrades: 8 } as const;

export function demoProof(demo: RealStats | null): { ok: true; why: string } | { ok: false; why: string } {
  const n = demo?.rCount ?? 0;
  if (!demo || !n) return { ok: false, why: "demo-only until proven: no real demo trades yet" };
  const ratio = consistencyRatio(demo);
  const wins = demo.winsR ?? 0;
  const pf = demo.avgLossR && n - wins > 0 ? ((demo.avgWinR ?? 0) * wins) / (demo.avgLossR * (n - wins)) : wins ? Infinity : 0;
  const wr = Math.round((wins / n) * 100);
  const be = demo.avgLossR ? Math.round((demo.avgLossR / ((demo.avgWinR ?? 0) + demo.avgLossR)) * 100) : 0;
  const f = (x: number | null) => (x === null ? "—" : x === Infinity ? "∞" : x.toFixed(2));
  const line = `demo ${n} trades, ${wr}% wins vs ${be}% needed (consistency ${f(ratio)}), ${demo.avgR === null ? "no R" : `${demo.avgR >= 0 ? "+" : ""}${demo.avgR.toFixed(2)}R avg`}, PF ${f(pf)}`;
  const ok = n >= DEMO_PROOF.minTrades && wins >= DEMO_PROOF.minWins && ratio !== null && ratio >= DEMO_PROOF.minRatio && pf >= DEMO_PROOF.minProfitFactor && demo.avgR !== null && demo.avgR > 0 && demo.pnl > 0;
  return ok ? { ok: true, why: `proven on demo: ${line}` } : { ok: false, why: `demo-only until proven: ${line} (needs ${DEMO_PROOF.minTrades}+ trades, consistency ${DEMO_PROOF.minRatio}+, PF ${DEMO_PROOF.minProfitFactor}+, ${DEMO_PROOF.minWins}+ wins, a profit)` };
}

/**
 * A settled lane (backtest done: ≥ 40% wins over 90–365 days) that is also
 * profitable goes straight to active: positive average R, profit factor ≥ 1,
 * not losing over the last 30 days, and real trades (once there are enough)
 * not losing either. Benched stays benched.
 */
export function promoteSettled(stage: { stage: Stage; why: string }, stats: LaneStats, settled: boolean, real: RealStats | null): { stage: Stage; why: string } {
  if (!settled || stage.stage !== "probation") return stage;
  const pfOk = stats.profitFactor === null || stats.profitFactor >= 1;
  const recentOk = !(stats.recentTrades >= 5 && stats.recentAvgR !== null && stats.recentAvgR < 0);
  const realOk = !real || real.closed < REAL_RULES.minClosed || real.avgR === null || real.avgR >= 0;
  if (stats.avgR > 0 && pfOk && recentOk && realOk) {
    return { stage: "active", why: `settled and profitable: ${Math.round(stats.winRate * 100)}% wins, +${stats.avgR.toFixed(2)}R avg${real && real.closed >= REAL_RULES.minClosed && real.avgR !== null ? `, real trades ${real.avgR >= 0 ? "+" : ""}${real.avgR.toFixed(2)}R` : ""}: promoted to active` };
  }
  return stage;
}

/**
 * Real trades outrank the backtest once there are enough of them: a lane
 * whose real trades lose on average is benched even if its replay looks good.
 */
export function applyRealResults(stage: { stage: Stage; why: string }, real: RealStats | null, backtestAvgR?: number | null): { stage: Stage; why: string } {
  if (!real || real.closed < REAL_RULES.minClosed || real.avgR === null) return stage;
  const n = real.rCount ?? real.closed;
  const sh = shrunkR(real, backtestAvgR)!;
  const r2 = (x: number) => `${x >= 0 ? "+" : ""}${x.toFixed(2)}R`;
  const facts = `real ${r2(real.avgR)} avg over ${n} trades (weighted ${r2(sh)})`;
  const trading = stage.stage === "active" || stage.stage === "probation";
  if (trading && (real.avgR < REAL_RULES.benchAvgR || sh < REAL_RULES.benchShrunk)) {
    return { stage: "benched", why: `real trades losing: ${facts} (backtest said ${stage.stage})` };
  }
  if (trading && (real.recentCount ?? 0) >= REAL_RULES.recentN && real.recentAvgR !== null && real.recentAvgR !== undefined && real.recentAvgR < REAL_RULES.recentBenchAvgR) {
    return { stage: "benched", why: `stopped working lately: last ${real.recentCount} real trades ${r2(real.recentAvgR)} avg (${facts})` };
  }
  if (stage.stage === "active" && sh < REAL_RULES.demoteShrunk) {
    return { stage: "probation", why: `real edge gone: ${facts}; back to probation` };
  }
  if (stage.stage === "probation" && n >= REAL_RULES.promoteMinClosed && sh >= REAL_RULES.promoteShrunk) {
    return { stage: "active", why: `proven with real trades: ${facts}; promoted to active` };
  }
  return { stage: stage.stage, why: `${stage.why}; ${facts}` };
}

// ── Demo → live (owner, Dec 16) ──────────────────────────────────────────────
// Demo is the training pipeline: every playbook × ticker is tested there. A lane that
// passes demoProof is added to LIVE (approved). Live is its own pipeline over its
// approved lanes: its own prices, its own trades and the owner's hand trades can bench
// one, and a benched live lane loses its approval (back to demo to prove itself again).
// Lanes live had already approved before the demo-proof rule keep their approval.

export type LiveApproval = { by: "demo" | "before-demo-proof"; at: string } | null;
/** When LIVE sent a lane back to demo: only demo trades closed after `at` can prove it again. */
export type LiveBench = { at: string; why: string } | null;

/**
 * How LIVE judges a lane demo promoted: on live's own closed trades since it was added.
 *   from minTrades: the average R (and the last REAL_RULES.recentN trades) must stay above 0
 *   before that:    out early once it is maxEarlyLossR down in total
 */
export const LIVE_RECORD = { minTrades: 8, maxEarlyLossR: -4 } as const;

export function liveRecord(own: RealStats | null): { ok: boolean; judged: boolean; why: string } {
  const n = own?.rCount ?? 0;
  if (!own || !n || own.avgR === null) return { ok: true, judged: false, why: "no live trades yet" };
  const r2 = (x: number) => `${x >= 0 ? "+" : ""}${x.toFixed(2)}R`;
  const facts = `live ${n} trades, ${r2(own.avgR)} avg`;
  if (n < LIVE_RECORD.minTrades) {
    const total = own.avgR * n;
    if (total <= LIVE_RECORD.maxEarlyLossR + 1e-9) return { ok: false, judged: true, why: `losing on live: ${r2(total)} in its first ${n} trades` };
    return { ok: true, judged: false, why: `${facts} (judged from ${LIVE_RECORD.minTrades})` };
  }
  if (own.avgR <= 0) return { ok: false, judged: true, why: `not profitable on live: ${facts}` };
  if (own.recentAvgR !== null && own.recentAvgR !== undefined && own.recentAvgR <= 0) {
    return { ok: false, judged: true, why: `stopped paying on live: last ${own.recentCount} trades ${r2(own.recentAvgR)} avg (${facts})` };
  }
  return { ok: true, judged: true, why: `holding on live: ${facts}` };
}

/**
 * Live's stage for one lane. `st` = live's own grade; `grandfather` = the one-time pass
 * that keeps lanes live already traded (active, under the old rule: not an FX major,
 * scalping, Asia reversal or a newer playbook). `record` = liveRecord for lanes demo
 * promoted; `demoLosing` = its demo trades now lose on average. Pure.
 */
export function liveGate(
  st: { stage: Stage; why: string },
  x: {
    approval: LiveApproval;
    proof: { ok: boolean; why: string };
    grandfather: boolean;
    oldRuleTraded: boolean;
    now: string;
    record?: { ok: boolean; judged: boolean; why: string };
    demoLosing?: boolean;
  },
): { stage: Stage; why: string; approval: LiveApproval } {
  const back = (why: string) => ({ stage: "benched" as Stage, why: x.approval ? `${why}; lost its live approval: back to demo to prove itself again` : why, approval: null });
  if (st.stage === "benched" || st.stage === "retired") return { ...back(st.why), stage: st.stage };
  const byDemo = x.approval?.by === "demo";
  // Demo's record can't outvote live's own.
  if ((byDemo || x.proof.ok) && x.record && !x.record.ok) return back(x.record.why);
  // Until live has enough trades of its own, a lane that starts losing on demo comes off.
  if (byDemo && x.demoLosing && !x.record?.judged) return back(`now losing on demo before live could judge it: ${x.proof.why}`);
  if (x.proof.ok || byDemo) {
    // A lane live already traded keeps its date, so its live record isn't wiped.
    const approval: LiveApproval = byDemo ? x.approval : { by: "demo", at: x.approval?.at ?? x.now };
    const added = byDemo ? "approved for live" : "passed on demo: added to live";
    return { stage: "active", why: `${added}; ${x.proof.why}${x.record ? `; ${x.record.why}` : ""}${st.stage !== "active" ? ` (live's own grade: ${st.stage})` : ""}`, approval };
  }
  if (x.approval) return { ...st, why: `approved for live before the demo-proof rule; ${st.why}`, approval: x.approval };
  if (x.grandfather && x.oldRuleTraded && st.stage === "active") {
    return { ...st, why: `approved for live before the demo-proof rule; ${st.why}`, approval: { by: "before-demo-proof", at: x.now } };
  }
  return { stage: "learning", why: `in demo training: ${x.proof.why}`, approval: null };
}
