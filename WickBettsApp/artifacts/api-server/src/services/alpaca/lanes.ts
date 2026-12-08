// 0DTE strategy lanes: variants of the opening-range-breakout 0DTE trade on
// SPY / QQQ, each judged on REAL option prices (Alpaca history) and then on its
// own paper trades. Pure: no I/O. Tested in lanes.test.ts.
//
// Life of a lane:  study (backtest) → paper (trades on Alpaca paper) → proven
// (eligible for the live desk) → retired. Every night lanes are re-scored with
// consistency first (winning weeks, not one lucky day), the best ones breed
// variants, and losers retire.

import { nyDate, nyMinutes, orbSignal, sessionBars, type Bar5 } from "../robinhood/zeroDte.js";
import { trailStop } from "../autotrade/trailing.js";
import { projectTakeProfit } from "./projection.js";
import { watchlist } from "../options/watchlist.js";

export interface LaneParams {
  /** Opening range length, minutes. */
  orbMinutes: 15 | 30;
  /** Max entry premium per share (hard ceiling $2.00). */
  priceCap: number;
  /** Last entry, minutes after midnight New York. */
  cutoffMin: number;
  /** Take profit, % of entry. */
  tpPct: number;
  /** Stop, % of entry lost. */
  slPct: number;
  /** Time stop, minutes after midnight New York. */
  timeStopMin: number;
  /** Minimum chance (%) the underlying reaches the target level by the time stop (projection.ts); 0 = off. */
  minReachPct: number;
}

export const MAX_ENTRY_PRICE = 2.0;
export const MIN_ENTRY_PRICE = 0.1;

export const PARAM_GRID: { [K in keyof LaneParams]: Array<LaneParams[K]> } = {
  orbMinutes: [15, 30],
  priceCap: [0.5, 0.75, 1, 1.5, 2],
  cutoffMin: [10 * 60 + 30, 11 * 60 + 30, 13 * 60],
  tpPct: [50, 100, 150],
  slPct: [30, 50],
  timeStopMin: [15 * 60, 15 * 60 + 30, 15 * 60 + 50],
  minReachPct: [0, 25, 40],
};

export function clampParams(p: Partial<LaneParams>): LaneParams {
  const pick = <K extends keyof LaneParams>(k: K, v: unknown): LaneParams[K] => ((PARAM_GRID[k] as unknown[]).includes(v) ? (v as LaneParams[K]) : PARAM_GRID[k][Math.floor(PARAM_GRID[k].length / 2)]!);
  const out = {
    orbMinutes: pick("orbMinutes", p.orbMinutes),
    priceCap: Math.min(MAX_ENTRY_PRICE, pick("priceCap", p.priceCap)),
    cutoffMin: pick("cutoffMin", p.cutoffMin),
    tpPct: pick("tpPct", p.tpPct),
    slPct: pick("slPct", p.slPct),
    timeStopMin: pick("timeStopMin", p.timeStopMin),
    minReachPct: p.minReachPct === undefined ? 0 : pick("minReachPct", p.minReachPct),
  };
  return out;
}

export function laneKey(underlying: string, p: LaneParams): string {
  return `${underlying}|${p.orbMinutes}|${p.priceCap}|${p.cutoffMin}|${p.tpPct}|${p.slPct}|${p.timeStopMin}|${p.minReachPct}`;
}

const hhmm = (m: number) => `${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}`;
export function describeLane(underlying: string, p: LaneParams): string {
  return `${underlying} ${p.orbMinutes}m ORB, ≤$${p.priceCap.toFixed(2)}, entries to ${hhmm(p.cutoffMin)}, +${p.tpPct}% / −${p.slPct}% (trailing), out by ${hhmm(p.timeStopMin)}${p.minReachPct ? `, needs ≥${p.minReachPct}% reach chance` : ""}`;
}

/** Starting population: a spread across the grid on SPY and QQQ. */
export function seedLanes(): Array<{ underlying: string; params: LaneParams }> {
  const base: LaneParams[] = [
    { orbMinutes: 15, priceCap: 2, cutoffMin: 13 * 60, tpPct: 100, slPct: 50, timeStopMin: 15 * 60 + 30, minReachPct: 0 },
    { orbMinutes: 15, priceCap: 1, cutoffMin: 11 * 60 + 30, tpPct: 100, slPct: 50, timeStopMin: 15 * 60 + 30, minReachPct: 25 },
    { orbMinutes: 30, priceCap: 1.5, cutoffMin: 11 * 60 + 30, tpPct: 50, slPct: 30, timeStopMin: 15 * 60, minReachPct: 0 },
    { orbMinutes: 15, priceCap: 0.75, cutoffMin: 10 * 60 + 30, tpPct: 150, slPct: 50, timeStopMin: 15 * 60 + 50, minReachPct: 0 },
    { orbMinutes: 30, priceCap: 2, cutoffMin: 13 * 60, tpPct: 50, slPct: 50, timeStopMin: 15 * 60, minReachPct: 0 },
    { orbMinutes: 15, priceCap: 1.5, cutoffMin: 10 * 60 + 30, tpPct: 50, slPct: 30, timeStopMin: 15 * 60, minReachPct: 0 },
  ];
  // SPY and QQQ (daily expiries) get the full spread; every other watchlist
  // ticker starts with the base lane and breeds from there if it earns it.
  return [
    ...["SPY", "QQQ"].flatMap((u) => base.map((params) => ({ underlying: u, params }))),
    ...watchlist().filter((t) => t !== "SPY" && t !== "QQQ").map((u) => ({ underlying: u, params: base[0]! })),
  ];
}

/** A child: one parameter moved to a neighboring grid value. */
export function mutate(p: LaneParams, rnd: () => number = Math.random): LaneParams {
  const keys = Object.keys(PARAM_GRID) as Array<keyof LaneParams>;
  const k = keys[Math.floor(rnd() * keys.length)]!;
  const grid = PARAM_GRID[k] as number[];
  const i = grid.indexOf(p[k] as number);
  let j = i < 0 ? Math.floor(grid.length / 2) : i + (rnd() < 0.5 ? -1 : 1);
  if (j < 0) j = 1;
  if (j >= grid.length) j = grid.length - 2;
  return clampParams({ ...p, [k]: grid[j] } as LaneParams);
}

// ── Replay on real option prices ────────────────────────────────────────────

export interface ReplayTrade {
  date: string;
  side: "call" | "put";
  contract: string;
  strike: number;
  entryMin: number;
  entry: number;
  exit: number;
  exitMin: number;
  reason: "target" | "stop" | "trail" | "time" | "close";
  /** Per contract, USD, after costs. */
  pnlUsd: number;
  /** In units of the risk taken (stop distance × 100). */
  r: number;
  /** Projected chance at entry of reaching the target by the time stop. */
  reachProb: number;
}

export interface OptionBarsDay {
  /** OCC symbol → strike/type and its 5-minute bars for the day. */
  [symbol: string]: { strike: number; type: "call" | "put"; bars: Bar5[] };
}

/** Per-contract round-trip cost estimate (fees + a little slippage each way). */
export const COST = { slipPct: 3, minSlip: 0.01, feesUsd: 0.1 };

/**
 * One session: ORB signal on the underlying's 5-minute bars, the contract
 * closest to the money whose next-bar open is within the cap, then its own
 * bars decide the exit (stop checked before target in the same bar).
 */
export function replayDay(underlying: Bar5[], options: OptionBarsDay, p: LaneParams): ReplayTrade | null {
  const day = sessionBars(underlying);
  if (day.length < 20) return null;
  const sig = orbSignal(day, p.cutoffMin, p.orbMinutes);
  if (!sig) return null;
  const entryT = day[sig.index]!.t + 5 * 60_000;
  const cands = Object.entries(options)
    .filter(([, o]) => o.type === sig.side && (sig.side === "call" ? o.strike >= sig.price - 0.5 : o.strike <= sig.price + 0.5))
    .map(([sym, o]) => ({ sym, ...o, at: o.bars.findIndex((b) => b.t === entryT) }))
    .filter((c) => c.at >= 0 && c.bars[c.at]!.o <= p.priceCap && c.bars[c.at]!.o >= MIN_ENTRY_PRICE)
    .sort((a, b) => Math.abs(a.strike - sig.price) - Math.abs(b.strike - sig.price));
  const pick = cands[0];
  if (!pick) return null;
  const slip = (px: number) => Math.max(COST.minSlip, (px * COST.slipPct) / 100);
  const entry = pick.bars[pick.at]!.o + slip(pick.bars[pick.at]!.o);
  const entryMin = nyMinutes(entryT);
  const proj = projectTakeProfit({ type: sig.side, strike: pick.strike, spot: sig.price, price: pick.bars[pick.at]!.o, entry, nowMin: entryMin, timeStopMin: p.timeStopMin, tpPct: p.tpPct, slPct: p.slPct });
  if (p.minReachPct && proj.reachProb * 100 < p.minReachPct) return null;
  const risk1 = entry * (p.slPct / 100);
  let stopPx = entry - risk1;
  let best = entry;
  const tpPx = entry * (1 + p.tpPct / 100);
  let exit = pick.bars[pick.bars.length - 1]!.c;
  let exitMin = nyMinutes(pick.bars[pick.bars.length - 1]!.t) + 5;
  let reason: ReplayTrade["reason"] = "close";
  for (let i = pick.at; i < pick.bars.length; i++) {
    const b = pick.bars[i]!;
    const m = nyMinutes(b.t);
    if (i > pick.at && m >= p.timeStopMin) {
      exit = b.o;
      exitMin = m;
      reason = "time";
      break;
    }
    if (b.l <= stopPx) {
      exit = Math.min(stopPx, i > pick.at ? b.o : stopPx);
      exitMin = m + 5;
      reason = stopPx > entry - risk1 + 1e-9 ? "trail" : "stop";
      break;
    }
    if (b.h >= tpPx) {
      exit = Math.max(tpPx, i > pick.at ? b.o : tpPx);
      exitMin = m + 5;
      reason = "target";
      break;
    }
    // Trail exactly like GenesisFX (trailing.ts), from the bar's best price.
    best = Math.max(best, b.h);
    const next = trailStop("buy", entry, risk1, best, stopPx);
    if (next !== null) stopPx = next;
  }
  exit = Math.max(0, exit - slip(exit));
  const pnlUsd = (exit - entry) * 100 - COST.feesUsd;
  const risk = entry * 100 * (p.slPct / 100);
  return { date: nyDate(entryT), side: sig.side, contract: pick.sym, strike: pick.strike, entryMin, entry: round2(entry), exit: round2(exit), exitMin, reason, pnlUsd: round2(pnlUsd), r: risk > 0 ? pnlUsd / risk : 0, reachProb: Math.round(proj.reachProb * 100) / 100 };
}

const round2 = (n: number) => Math.round(n * 100) / 100;

// ── Scoring: consistency first ─────────────────────────────────────────────

export interface LaneStats {
  trades: number;
  winRate: number;
  expectancyUsd: number;
  expectancyR: number;
  profitFactor: number | null;
  maxDrawdownUsd: number;
  weeks: number;
  /** Share of weeks with a profit. */
  winningWeeks: number;
  totalUsd: number;
  /** 0–1: steady (high) vs streaky (low). */
  consistency: number;
  score: number;
}

/** ISO-ish week key (Monday date) for a YYYY-MM-DD. */
function weekOf(date: string): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

export function laneStats(trades: Array<{ date: string; pnlUsd: number; r: number }>): LaneStats {
  const n = trades.length;
  const wins = trades.filter((t) => t.pnlUsd > 0);
  const gross = wins.reduce((a, t) => a + t.pnlUsd, 0);
  const loss = -trades.filter((t) => t.pnlUsd < 0).reduce((a, t) => a + t.pnlUsd, 0);
  let eq = 0;
  let peak = 0;
  let dd = 0;
  for (const t of [...trades].sort((a, b) => a.date.localeCompare(b.date))) {
    eq += t.pnlUsd;
    peak = Math.max(peak, eq);
    dd = Math.max(dd, peak - eq);
  }
  const byWeek = new Map<string, number>();
  for (const t of trades) byWeek.set(weekOf(t.date), (byWeek.get(weekOf(t.date)) ?? 0) + t.pnlUsd);
  const weekly = [...byWeek.values()];
  const winningWeeks = weekly.length ? weekly.filter((w) => w > 0).length / weekly.length : 0;
  const expR = n ? trades.reduce((a, t) => a + t.r, 0) / n : 0;
  const total = gross - loss;
  // Consistency: winning weeks, and how much of the profit isn't one big week.
  const best = weekly.length ? Math.max(...weekly) : 0;
  const concentration = total > 0 ? Math.min(1, best / total) : 1;
  const consistency = weekly.length >= 2 ? Math.max(0, Math.min(1, 0.7 * winningWeeks + 0.3 * (1 - concentration))) : 0;
  const sample = Math.sqrt(Math.min(n, 60) / 60);
  const score = expR > 0 ? expR * sample * (0.4 + consistency) : expR * sample;
  return {
    trades: n,
    winRate: n ? wins.length / n : 0,
    expectancyUsd: n ? total / n : 0,
    expectancyR: expR,
    profitFactor: loss > 0 ? gross / loss : gross > 0 ? null : 0,
    maxDrawdownUsd: dd,
    weeks: weekly.length,
    winningWeeks,
    totalUsd: total,
    consistency,
    score,
  };
}

export const PROMOTION = {
  /** study → paper */
  backtestMinTrades: 15,
  backtestMinWinningWeeks: 0.5,
  /** paper → proven */
  paperMinTrades: 15,
  paperMinWeeks: 3,
  paperMinWinningWeeks: 0.6,
  /** retire a paper lane */
  retireAfterTrades: 15,
} as const;

export type Stage = "study" | "paper" | "proven" | "retired";

/** Combined score: paper results take over as they accumulate. */
export function blendedScore(bt: LaneStats | null, paper: LaneStats | null): number {
  const w = paper ? Math.min(1, paper.trades / 30) : 0;
  return (bt?.score ?? 0) * (1 - w) + (paper?.score ?? 0) * w;
}

/** Where a lane should be, given its backtest and paper record. */
export function nextStage(stage: Stage, bt: LaneStats | null, paper: LaneStats | null, recentPaper?: LaneStats | null): { stage: Stage; why: string } {
  if (stage === "retired") return { stage, why: "retired" };
  if (stage === "study") {
    if (!bt) return { stage, why: "waiting for its backtest" };
    if (bt.trades < PROMOTION.backtestMinTrades) return { stage: "retired", why: `only ${bt.trades} backtest trades: the rules rarely fire` };
    if (bt.expectancyR > 0 && bt.winningWeeks >= PROMOTION.backtestMinWinningWeeks) return { stage: "paper", why: `backtest ${fmtR(bt.expectancyR)} per trade, ${pct(bt.winningWeeks)} winning weeks: paper trading it` };
    return { stage: "retired", why: `backtest ${fmtR(bt.expectancyR)} per trade, ${pct(bt.winningWeeks)} winning weeks` };
  }
  if (!paper || paper.trades < PROMOTION.retireAfterTrades) return { stage, why: `${paper?.trades ?? 0} paper trades so far` };
  if (stage === "proven" && recentPaper && recentPaper.trades >= 10 && recentPaper.expectancyR < 0) return { stage: "paper", why: `last ${recentPaper.trades} paper trades lost ${fmtR(recentPaper.expectancyR)} per trade: back to paper only` };
  if (paper.expectancyR < 0) return { stage: "retired", why: `paper ${fmtR(paper.expectancyR)} per trade over ${paper.trades} trades` };
  if (stage === "paper" && paper.trades >= PROMOTION.paperMinTrades && paper.weeks >= PROMOTION.paperMinWeeks && paper.winningWeeks >= PROMOTION.paperMinWinningWeeks) {
    return { stage: "proven", why: `paper ${fmtR(paper.expectancyR)} per trade, ${pct(paper.winningWeeks)} winning weeks over ${paper.weeks} weeks` };
  }
  return { stage, why: `paper ${fmtR(paper.expectancyR)} per trade, ${pct(paper.winningWeeks)} winning weeks` };
}

const fmtR = (r: number) => `${r >= 0 ? "+" : ""}${r.toFixed(2)}R`;
const pct = (x: number) => `${Math.round(x * 100)}%`;

/** Strikes worth fetching for a session: within ±range of where the day traded. */
export function strikeWindow(underlying: Bar5[], step: number, extra: number): number[] {
  const day = sessionBars(underlying);
  if (!day.length) return [];
  const lo = Math.floor((Math.min(...day.map((b) => b.l)) - extra) / step) * step;
  const hi = Math.ceil((Math.max(...day.map((b) => b.h)) + extra) / step) * step;
  const out: number[] = [];
  for (let k = lo; k <= hi + 1e-9; k += step) out.push(Math.round(k * 100) / 100);
  return out;
}
