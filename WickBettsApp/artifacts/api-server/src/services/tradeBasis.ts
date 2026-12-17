// The "why" behind a trade: the lane (or playbook) that took it and its stat
// card, so every open trade in the app shows what justified the entry.
//
// Built once when the bot places the order (asOf "entry": the stats exactly as
// they were when it decided) and stored with the order event / position. When
// no snapshot exists (older trades, a restart that lost the in-memory record),
// the lane's current grading is shown instead (asOf "current").
//
// Stats are preformatted chips so the app renders every bot's card the same way.

import { CONFLUENCE_SHORT } from "./autotrade/confluence.js";
import type { AutotradeStrategy, PropLane, OptionLane, StockLane } from "../lib/db.js";
import { playbookByKey, type LaneStats } from "./autotrade/pipeline.js";
import type { PropLaneStats } from "./autotrade/propfirm/lanes.js";
import { describeLane, STAGE_LABEL as OPTION_STAGE_LABEL, type LaneParams, type LaneStats as OptionLaneStats } from "./alpaca/lanes.js";
import type { PlaybookStats } from "./crypto/playbooks.js";

export interface BasisStat {
  label: string;
  value: string;
  /** good / bad colours the value; neutral (default) leaves it plain. */
  tone?: "good" | "bad" | "neutral";
}

export interface TradeBasis {
  /** lane = a graded strategy lane; playbook = a crypto playbook; hand = opened by hand; unmatched = bot trade whose lane isn't known. */
  kind: "lane" | "playbook" | "hand" | "unmatched";
  /** e.g. "S/R + FVG + RSI · 15m · XAUUSD". */
  title: string;
  /** Set on a mixed lane: the confluences that must all agree, appended to the strategy (e.g. ["Order flow", "NY / Asia session"]). */
  mixed?: string[] | null;
  laneId?: string | null;
  /** Lane stage when the trade was taken: learning | probation | active | benched, or the options / crypto equivalents. */
  stage?: string | null;
  stageReason?: string | null;
  /** Where the numbers come from: "backtest", "paper trades", "shadow trades"… */
  source?: string | null;
  stats: BasisStat[];
  /** The signal that fired. */
  why?: string | null;
  gradedAt?: string | null;
  /** entry = snapshot taken when the bot placed the order; current = the lane's latest grading. */
  asOf: "entry" | "current";
}

const pct = (x: number | null | undefined) => (x === null || x === undefined || !Number.isFinite(x) ? "—" : `${Math.round(x * 100)}%`);
const r2 = (x: number | null | undefined) => (x === null || x === undefined || !Number.isFinite(x) ? "—" : `${x >= 0 ? "+" : ""}${x.toFixed(2)}R`);
const pf = (x: number | null | undefined) => (x === null || x === undefined ? "∞" : Number.isFinite(x) ? x.toFixed(2) : "—");
const toneOf = (x: number | null | undefined, good = 0): BasisStat["tone"] => (x === null || x === undefined || !Number.isFinite(x) ? "neutral" : x > good ? "good" : x < good ? "bad" : "neutral");
const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null);

/** Win rate, avg R, profit factor, sample size, last 30 days and drawdown from a pipeline LaneStats. */
function laneStatChips(s: Partial<LaneStats> | null | undefined): BasisStat[] {
  if (!s || !s.trades) return [{ label: "Trades", value: "0", tone: "neutral" }];
  const out: BasisStat[] = [
    // A win rate is only good or bad next to its payoff, so it takes the expectancy's colour.
    { label: "Win rate", value: pct(s.winRate), tone: toneOf(s.avgR) },
    { label: "Avg", value: r2(s.avgR), tone: toneOf(s.avgR) },
    { label: "PF", value: pf(s.profitFactor), tone: s.profitFactor === null ? "good" : toneOf((s.profitFactor ?? 0) - 1) },
    { label: "Trades", value: String(s.trades) },
  ];
  if (s.recentAvgR !== null && s.recentAvgR !== undefined && (s.recentTrades ?? 0) > 0) out.push({ label: `Last 30d (${s.recentTrades})`, value: r2(s.recentAvgR), tone: toneOf(s.recentAvgR) });
  if (s.maxDrawdownR) out.push({ label: "Max DD", value: `−${Math.abs(s.maxDrawdownR).toFixed(1)}R` });
  // Mixed lane: what the strategy alone made, and the mix on trades it never saw.
  if (s.mix) {
    out.push({ label: `Alone (${s.mix.base.trades})`, value: r2(s.mix.base.avgR), tone: toneOf(s.mix.base.avgR) });
    out.push({ label: `Mix unseen (${s.mix.test.n})`, value: r2(s.mix.test.avgR), tone: toneOf(s.mix.test.avgR) });
  }
  return out;
}

/** GenesisFX / Tradovate lanes (autotrade_strategies). */
export function strategyBasis(s: AutotradeStrategy, why?: string | null, asOf: TradeBasis["asOf"] = "entry"): TradeBasis {
  const pb = s.playbook ? playbookByKey(s.playbook) : null;
  const name = pb?.name ?? STRATEGY_NAMES[s.type] ?? s.type;
  const mix = (s.stats as Partial<LaneStats> | null)?.mix;
  const mixed = mix ? mix.keys.map((k) => CONFLUENCE_SHORT[k]) : null;
  return {
    kind: "lane",
    title: mixed ? `Mixed: ${name} + ${mixed.join(" + ")} · ${s.timeframe} · ${s.symbol}` : `${name} · ${s.timeframe} · ${s.symbol}`,
    mixed,
    laneId: s.id,
    stage: s.stage,
    stageReason: s.stageReason,
    source: s.managed ? "backtest + the bot's own trades" : "manual lane",
    stats: laneStatChips(s.stats as Partial<LaneStats> | null),
    why: why ?? null,
    gradedAt: iso(s.gradedAt),
    asOf,
  };
}

const STRATEGY_NAMES: Record<string, string> = {
  ema_cross: "EMA cross",
  smc_confluence: "S/R + FVG + RSI",
  candle_confluence: "Candles at key levels",
  scalp: "Trend pullback scalp",
  trend_pullback: "Trend pullback 1:2",
  sma_entry: "20/50 SMA pullback entry",
  sma_bounce: "20 / 50 / 100 SMA bounce or rejection",
  session_retest: "Session level break & retest",
  level_reversal: "Asia level reversal",
  key_reversal: "Key-level reversal",
  gap_fill: "Gap fill",
  liquidity_grab: "Liquidity grab reversal",
  gap_go: "Gap & go",
  mtf_pattern: "Pattern → 5m entry",
  orb_retest: "Opening range break & retest",
};

/** Prop lanes (prop_lanes): playbook × CME micro × fixed R:R. */
export function propLaneBasis(l: PropLane, why?: string | null, asOf: TradeBasis["asOf"] = "entry"): TradeBasis {
  const pb = playbookByKey(l.playbook);
  const s = l.stats as Partial<PropLaneStats> | null;
  const stats = laneStatChips(s);
  if (s?.shared) stats.push({ label: `CFD lane (${s.shared.trades})`, value: r2(s.shared.avgR), tone: toneOf(s.shared.avgR) });
  if (l.tradesPerDay) stats.push({ label: "Per day", value: l.tradesPerDay.toFixed(1) });
  return {
    kind: "lane",
    title: `${pb?.name ?? l.playbook}${pb ? ` · ${pb.timeframe}` : ""} · ${l.symbol} · 1:${l.rr}`,
    laneId: l.id,
    stage: l.stage,
    stageReason: l.stageReason,
    source: `replayed on ${l.historyDays} days of futures bars`,
    stats,
    why: why ?? null,
    gradedAt: iso(l.gradedAt),
    asOf,
  };
}

/** Options lab lanes (option_lanes): paper record first, backtest behind it. */
export function optionLaneBasis(l: OptionLane, why?: string | null, asOf: TradeBasis["asOf"] = "entry"): TradeBasis {
  const paper = l.paper as Partial<OptionLaneStats> | null;
  const bt = (l.backtest as { stats?: Partial<OptionLaneStats> } | null)?.stats ?? null;
  const usePaper = !!paper?.trades;
  const s = usePaper ? paper : bt;
  const stats: BasisStat[] = s?.trades
    ? [
        { label: "Win rate", value: pct(s.winRate), tone: toneOf((s.expectancyUsd ?? 0)) },
        { label: "Per trade", value: `${(s.expectancyUsd ?? 0) >= 0 ? "+" : "−"}$${Math.abs(s.expectancyUsd ?? 0).toFixed(0)}`, tone: toneOf(s.expectancyUsd) },
        { label: "PF", value: pf(s.profitFactor), tone: s.profitFactor === null ? "good" : toneOf((s.profitFactor ?? 0) - 1) },
        { label: "Trades", value: String(s.trades) },
        ...(s.weeks ? [{ label: "Winning weeks", value: pct(s.winningWeeks) } as BasisStat] : []),
      ]
    : [{ label: "Trades", value: "0" }];
  if (usePaper && bt?.trades) stats.push({ label: `Backtest (${bt.trades})`, value: pct(bt.winRate), tone: toneOf(bt.expectancyUsd) });
  const stage = l.stage as keyof typeof OPTION_STAGE_LABEL;
  return {
    kind: "lane",
    title: describeLane(l.underlying, l.params as LaneParams),
    laneId: l.id,
    stage: OPTION_STAGE_LABEL[stage] ?? l.stage,
    stageReason: l.note,
    source: usePaper ? "paper trades" : "backtest on real option prices",
    stats,
    why: why ?? null,
    gradedAt: iso(l.updatedAt),
    asOf,
  };
}

/** Stock bot lanes (stock_lanes): playbook × ticker. */
export function stockLaneBasis(l: StockLane, why?: string | null, asOf: TradeBasis["asOf"] = "current"): TradeBasis {
  return {
    kind: "lane",
    title: `${l.playbook.replace(/_/g, " ")} · ${l.symbol}`,
    laneId: l.id,
    stage: l.stage,
    stageReason: l.stageReason,
    source: "graded on Robinhood price history",
    stats: laneStatChips(l.stats as Partial<LaneStats> | null),
    why: why ?? null,
    gradedAt: iso(l.gradedAt),
    asOf,
  };
}

const CRYPTO_NAMES: Record<string, string> = { new_launch: "New launch", trending: "Trending", majors: "Majors" };

/** pump.fun / majors playbooks (crypto_playbooks): paper record, shadow record behind it. */
export function cryptoPlaybookBasis(
  strategy: string,
  row: { stage: string; note: string | null; stats: unknown; updatedAt?: Date | null } | null,
  why?: string | null,
  asOf: TradeBasis["asOf"] = "entry",
): TradeBasis {
  const st = (row?.stats ?? null) as { paper?: PlaybookStats; shadow?: PlaybookStats; recent?: PlaybookStats } | null;
  const chips = (s: PlaybookStats | undefined, tag: string): BasisStat[] =>
    s?.n
      ? [
          { label: `${tag} win rate`, value: pct(s.winRate), tone: toneOf(s.avgPct) },
          { label: `${tag} avg`, value: `${s.avgPct >= 0 ? "+" : ""}${s.avgPct.toFixed(1)}%`, tone: toneOf(s.avgPct) },
          { label: "PF", value: pf(s.profitFactor), tone: s.profitFactor === null ? "good" : toneOf(s.profitFactor - 1) },
          { label: `${tag} trades`, value: String(s.n) },
        ]
      : [];
  const stats = [...chips(st?.paper, "Paper"), ...(st?.shadow?.n ? [{ label: `Shadow (${st.shadow.n})`, value: pct(st.shadow.winRate), tone: toneOf(st.shadow.avgPct) } as BasisStat] : [])];
  return {
    kind: "playbook",
    title: `${CRYPTO_NAMES[strategy] ?? strategy} playbook`,
    laneId: strategy,
    stage: row?.stage ?? null,
    stageReason: row?.note ?? null,
    source: st?.paper?.n ? "paper trades (last 14 days)" : st?.shadow?.n ? "shadow trades (last 14 days)" : null,
    stats: stats.length ? stats : [{ label: "Trades", value: "0" }],
    why: why ?? null,
    gradedAt: iso(row?.updatedAt ?? null),
    asOf,
  };
}

export const handBasis = (): TradeBasis => ({ kind: "hand", title: "Opened by hand", stats: [], why: "Not a bot trade: no lane behind it.", asOf: "current" });

export const unmatchedBasis = (why?: string | null): TradeBasis => ({
  kind: "unmatched",
  title: "Lane not matched yet",
  stats: [],
  why: why ?? "The bot hasn't tied this position to its order yet (it checks every few seconds).",
  asOf: "current",
});

/** A stored snapshot, if the value looks like one. */
export function asBasis(x: unknown): TradeBasis | null {
  return x && typeof x === "object" && typeof (x as TradeBasis).title === "string" && Array.isArray((x as TradeBasis).stats) ? (x as TradeBasis) : null;
}
