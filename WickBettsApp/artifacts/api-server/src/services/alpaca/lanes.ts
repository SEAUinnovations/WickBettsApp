// Options strategy lanes on real option prices, any horizon:
//   0dte   (priority)  same-day contracts, opening-range breakout, entry ≤ $2.00
//   day                next expiry out (1–7 days), same intraday signal, flat by the close
//   swing              monthly contracts 3–6 weeks out, daily-chart breakout in
//                      the trend, held up to N trading days
// Each lane is judged on REAL option prices (Alpaca history) and then on its
// own paper trades. Pure: no I/O. Tested in lanes.test.ts.
//
// Life of a lane:  study (backtest) → paper (trades on Alpaca paper) → proven
// (eligible for the live desks) → retired. Every night lanes are re-scored with
// consistency first (winning weeks, not one lucky day), the best ones breed
// variants, and losers retire.

import { nyDate, nyMinutes, OPTIONS_FIRST_ENTRY_MIN, orbSignal, sessionBars, ZERO_DTE, zeroDtePrice, type Bar5 } from "../robinhood/zeroDte.js";
import { optionTrailStop } from "../autotrade/trailing.js";
import { projectTakeProfit } from "./projection.js";
import { watchlist } from "../options/watchlist.js";
import { entryTags, genesisIdea, isGenesisSignal, OPTION_SIGNALS, signalLabel, underlyingLevels, type OptionSignal } from "./genesisOptions.js";
import type { Tags } from "../autotrade/confluence.js";
import { flowConfirms, tapeEvidence, type FlowRead } from "./flow.js";
import { planStrike } from "./liquidity.js";
import { recordT } from "./edgeMath.js";

export type Horizon = "0dte" | "day" | "swing";
export const HORIZONS: Horizon[] = ["0dte", "day", "swing"];
export const HORIZON_LABEL: Record<Horizon, string> = { "0dte": "0DTE", day: "Day trade", swing: "Swing" };

export interface LaneParams {
  horizon: Horizon;
  /**
   * Entry signal on the underlying: "orb" (opening-range breakout) or a
   * GenesisFX playbook (genesisOptions.ts), with its stop/target and proven confluences.
   */
  signal: OptionSignal;
  /** Opening range length, minutes (0dte / day). */
  orbMinutes: 15 | 30;
  /** Max entry premium per share (0DTE: hard ceiling $2.00). */
  priceCap: number;
  /** Last entry, minutes after midnight New York (0dte / day). */
  cutoffMin: number;
  /** Take profit, % of entry. */
  tpPct: number;
  /** Stop, % of entry lost. */
  slPct: number;
  /** Time stop, minutes after midnight New York (0dte / day). */
  timeStopMin: number;
  /** Minimum chance (%) the underlying reaches the target level by the time stop (0dte); 0 = off. */
  minReachPct: number;
  /** Swing: exit after this many trading days. */
  holdDays: number;
}

/** 0DTE entries never above this (decay); other horizons have their own grids. */
export const MAX_ENTRY_PRICE = 2.0;
export const MIN_ENTRY_PRICE = 0.1;

type Grid = { [K in Exclude<keyof LaneParams, "horizon">]: Array<LaneParams[K]> };
export const GRIDS: Record<Horizon, Grid> = {
  "0dte": {
    signal: [...OPTION_SIGNALS],
    orbMinutes: [15, 30],
    priceCap: [0.5, 0.75, 1, 1.5, 2],
    cutoffMin: [10 * 60 + 30, 11 * 60 + 30, 13 * 60],
    tpPct: [50, 100, 150],
    slPct: [30, 50],
    timeStopMin: [15 * 60, 15 * 60 + 30, 15 * 60 + 50],
    minReachPct: [0, 25, 40],
    holdDays: [0],
  },
  day: {
    signal: [...OPTION_SIGNALS],
    orbMinutes: [15, 30],
    priceCap: [1, 2, 3, 4],
    cutoffMin: [10 * 60 + 30, 11 * 60 + 30, 13 * 60, 14 * 60 + 30],
    tpPct: [30, 50, 100],
    slPct: [25, 40],
    timeStopMin: [15 * 60, 15 * 60 + 30, 15 * 60 + 50],
    minReachPct: [0],
    holdDays: [0],
  },
  swing: {
    signal: ["orb"],
    orbMinutes: [15],
    priceCap: [2, 3, 5, 8],
    cutoffMin: [16 * 60],
    tpPct: [40, 60, 100],
    slPct: [30, 40, 50],
    timeStopMin: [15 * 60 + 45],
    minReachPct: [0],
    holdDays: [5, 10, 15],
  },
};
/** The 0DTE grid (kept for callers that predate horizons). */
export const PARAM_GRID = GRIDS["0dte"];

export function clampParams(p: Partial<LaneParams>): LaneParams {
  const horizon: Horizon = p.horizon === "day" || p.horizon === "swing" ? p.horizon : "0dte";
  const g = GRIDS[horizon];
  const pick = <K extends keyof Grid>(k: K, v: unknown): LaneParams[K] => ((g[k] as unknown[]).includes(v) ? (v as LaneParams[K]) : (g[k][Math.floor(g[k].length / 2)] as LaneParams[K]));
  return {
    horizon,
    // Lanes saved before signals existed are ORB lanes.
    signal: (g.signal as string[]).includes(p.signal as string) ? (p.signal as OptionSignal) : "orb",
    orbMinutes: pick("orbMinutes", p.orbMinutes),
    priceCap: horizon === "0dte" ? Math.min(MAX_ENTRY_PRICE, pick("priceCap", p.priceCap)) : pick("priceCap", p.priceCap),
    cutoffMin: pick("cutoffMin", p.cutoffMin),
    tpPct: pick("tpPct", p.tpPct),
    slPct: pick("slPct", p.slPct),
    timeStopMin: pick("timeStopMin", p.timeStopMin),
    minReachPct: p.minReachPct === undefined ? 0 : pick("minReachPct", p.minReachPct),
    holdDays: pick("holdDays", p.holdDays),
  };
}

export function laneKey(underlying: string, p: LaneParams): string {
  // ORB lanes keep their old keys; GenesisFX lanes add the playbook.
  return `${underlying}|${p.horizon}|${p.orbMinutes}|${p.priceCap}|${p.cutoffMin}|${p.tpPct}|${p.slPct}|${p.timeStopMin}|${p.minReachPct}|${p.holdDays}${p.signal !== "orb" ? `|${p.signal}` : ""}`;
}

const hhmm = (m: number) => `${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}`;
export function describeLane(underlying: string, p: LaneParams): string {
  if (p.horizon === "swing") {
    return `${underlying} swing: daily breakout with the trend, monthly contract 3–6 weeks out ≤$${p.priceCap.toFixed(2)}, +${p.tpPct}% / −${p.slPct}% (trailing), out after ${p.holdDays} days`;
  }
  const what = p.horizon === "0dte" ? "0DTE" : "day trade (next expiry)";
  const sig = isGenesisSignal(p.signal) ? `${signalLabel(p.signal)} + Greeks` : `${p.orbMinutes}m ORB`;
  return `${underlying} ${what}: ${sig}, ≤$${p.priceCap.toFixed(2)}, entries to ${hhmm(p.cutoffMin)}, +${p.tpPct}% / −${p.slPct}% (trailing), out by ${hhmm(p.timeStopMin)}${p.minReachPct ? `, needs ≥${p.minReachPct}% reach chance` : ""}`;
}

/**
 * Starting population. 0DTE is the priority: SPY and QQQ get six 0DTE
 * variants each. Every watchlist ticker also gets a day-trade lane and a swing
 * lane; tickers with weekly expiries get a 0DTE lane for their expiry day.
 */
export function seedLanes(): Array<{ underlying: string; params: LaneParams }> {
  const z = (x: Partial<LaneParams>) => clampParams({ horizon: "0dte", ...x });
  const base0: LaneParams[] = [
    z({ orbMinutes: 15, priceCap: 2, cutoffMin: 13 * 60, tpPct: 100, slPct: 50, timeStopMin: 15 * 60 + 30, minReachPct: 0 }),
    z({ orbMinutes: 15, priceCap: 1, cutoffMin: 11 * 60 + 30, tpPct: 100, slPct: 50, timeStopMin: 15 * 60 + 30, minReachPct: 25 }),
    z({ orbMinutes: 30, priceCap: 1.5, cutoffMin: 11 * 60 + 30, tpPct: 50, slPct: 30, timeStopMin: 15 * 60, minReachPct: 0 }),
    z({ orbMinutes: 15, priceCap: 0.75, cutoffMin: 10 * 60 + 30, tpPct: 150, slPct: 50, timeStopMin: 15 * 60 + 50, minReachPct: 0 }),
    z({ orbMinutes: 30, priceCap: 2, cutoffMin: 13 * 60, tpPct: 50, slPct: 50, timeStopMin: 15 * 60, minReachPct: 0 }),
    z({ orbMinutes: 15, priceCap: 1.5, cutoffMin: 10 * 60 + 30, tpPct: 50, slPct: 30, timeStopMin: 15 * 60, minReachPct: 0 }),
  ];
  const day = clampParams({ horizon: "day", orbMinutes: 15, priceCap: 3, cutoffMin: 13 * 60, tpPct: 50, slPct: 40, timeStopMin: 15 * 60 + 30 });
  const swing = clampParams({ horizon: "swing", priceCap: 5, tpPct: 60, slPct: 40, holdDays: 10 });
  const others = watchlist().filter((t) => t !== "SPY" && t !== "QQQ");
  // GenesisFX playbooks on SPX, SPY and QQQ (0DTE) and SPY / QQQ (day trades): the same
  // principles as the futures bot, with Greeks added to the confluence. Breeding spreads
  // the winners' signals to other tickers (a child can change its signal).
  const g0 = (signal: OptionSignal) => z({ signal, priceCap: 1.5, cutoffMin: 13 * 60, tpPct: 100, slPct: 50, timeStopMin: 15 * 60 + 30, minReachPct: 0 });
  const gDay = (signal: OptionSignal) => clampParams({ horizon: "day", signal, priceCap: 3, cutoffMin: 13 * 60, tpPct: 50, slPct: 40, timeStopMin: 15 * 60 + 30 });
  const genesis: OptionSignal[] = ["smc_15m", "ema_15m", "pattern_30m", "pattern_1h", "pattern_1h_orb", "orb_15m", "candles_5m"];
  return [
    ...["SPX", "SPY", "QQQ"].flatMap((u) => genesis.map((sg) => ({ underlying: u, params: g0(sg) }))),
    ...["SPY", "QQQ"].flatMap((u) => genesis.map((sg) => ({ underlying: u, params: gDay(sg) }))),
    // SPX 0DTE (priority): modeled SPXW prices, entries ≤ $2.00, its own tab in the app.
    ...base0.map((params) => ({ underlying: "SPX", params })),
    ...["SPY", "QQQ"].flatMap((u) => [...base0.map((params) => ({ underlying: u, params })), { underlying: u, params: day }, { underlying: u, params: swing }]),
    ...others.flatMap((u) => [
      { underlying: u, params: base0[0]! },
      { underlying: u, params: day },
      { underlying: u, params: swing },
    ]),
  ];
}

/** A child: one parameter moved to a neighbouring value on its horizon's grid. */
export function mutate(p: LaneParams, rnd: () => number = Math.random): LaneParams {
  const g = GRIDS[p.horizon];
  const keys = (Object.keys(g) as Array<keyof Grid>).filter((k) => (g[k] as unknown[]).length > 1);
  const k = keys[Math.floor(rnd() * keys.length)]!;
  const grid = g[k] as number[];
  const i = grid.indexOf(p[k] as number);
  let j = i < 0 ? Math.floor(grid.length / 2) : i + (rnd() < 0.5 ? -1 : 1);
  if (j < 0) j = 1;
  if (j >= grid.length) j = grid.length - 2;
  return clampParams({ ...p, [k]: grid[j] } as LaneParams);
}

// ── Replay on real option prices ────────────────────────────────────────────

export interface ReplayTrade {
  date: string;
  /** Swing trades: the day it closed. */
  exitDate?: string;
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
  /** Projected chance at entry of reaching the target by the time stop (0DTE). */
  reachProb: number | null;
  /** GenesisFX lanes: what each confluence said at entry (proves which ones may block). */
  tags?: Tags;
  /** GenesisFX lanes: why the playbook took it. */
  why?: string;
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
/** usePlan = false: nearest strike, no liquidity target (exit-mechanics tests only). */
export function replayDay(underlying: Bar5[], options: OptionBarsDay, p: LaneParams, firstEntryMin: number = OPTIONS_FIRST_ENTRY_MIN, history?: Bar5[], usePlan = true): ReplayTrade | null {
  const day = sessionBars(underlying);
  if (day.length < 20) return null;
  // Same first entry minute and price-action/volume check as live, so the backtest scores what the bot can actually trade.
  const sig = confirmedOrb(day, history ?? day, p, firstEntryMin);
  if (!sig) return null;
  // Strike aimed at the next liquidity pool; the opening range's far edge is the fallback stop.
  const upto = (history ?? day).filter((b) => b.t <= day[sig.index]!.t);
  return walkOption(day, sig.index, sig.side, sig.price, options, p, null, usePlan ? { history: upto, fallbackStop: sig.side === "call" ? sig.rangeLow : sig.rangeHigh } : undefined);
}

/**
 * GenesisFX lane, one session: walk the day's 5m candles from the first entry
 * minute; the first candle on which the playbook gives an idea (on the
 * underlying's own history up to that candle) is the trade. Long → call,
 * short → put; the idea's stop/target on the underlying also close the option.
 * history: regular-session 5m bars up to and including the day (oldest first).
 */
export function replayGenesisDay(history: Bar5[], date: string, options: OptionBarsDay, p: LaneParams, symbol: string, firstEntryMin: number = OPTIONS_FIRST_ENTRY_MIN): ReplayTrade | null {
  if (!isGenesisSignal(p.signal)) return null;
  const start = history.findIndex((b) => nyDate(b.t) === date);
  if (start < 0) return null;
  const day = history.slice(start).filter((b) => nyDate(b.t) === date);
  if (day.length < 20) return null;
  for (let j = 0; j < day.length - 1; j++) {
    const closeT = day[j]!.t + 300_000;
    const closeMin = nyMinutes(day[j]!.t) + 5;
    if (closeMin < firstEntryMin) continue;
    if (closeMin > p.cutoffMin) return null;
    const upto = history.slice(Math.max(0, start + j + 1 - GENESIS_HISTORY_BARS), start + j + 1);
    const idea = genesisIdea(p.signal, upto, symbol, closeT);
    if (!idea) continue;
    const side = idea.side === "buy" ? "call" : "put";
    // The playbook's own stop stays; the target and strike come from the liquidity plan.
    const t = walkOption(day, j, side, idea.referencePrice, options, p, underlyingLevels(idea, 2), { history: upto, keepStop: true });
    if (!t) continue;
    return { ...t, tags: entryTags(upto, p.signal, idea, closeT), why: `${idea.reason}${t.why ? `; ${t.why}` : ""}` };
  }
  return null;
}

/**
 * The first opening-range breakout from `earliest`, with its tape read
 * (flow.ts). The tape no longer gates it: volume, order flow and the candle's
 * close feed the probability model (targetProb.ts) through planStrike, which
 * decides.
 */
export function confirmedOrb(day: Bar5[], history: Bar5[], p: Pick<LaneParams, "cutoffMin" | "orbMinutes">, earliest: number): (NonNullable<ReturnType<typeof orbSignal>> & { flow: FlowRead }) | null {
  const sig = orbSignal(day, p.cutoffMin, p.orbMinutes, earliest);
  return sig ? { ...sig, flow: flowConfirms(history, day[sig.index]!, sig.side) } : null;
}

/** 5m bars of underlying history a GenesisFX playbook sees (about 32 sessions). */
export const GENESIS_HISTORY_BARS = 2500;

/**
 * Buys the contract nearest the money under the cap at the next candle's open
 * after signal bar `si`, then walks its bars: option stop / target / trail /
 * time stop, and (GenesisFX lanes) the underlying's own stop and target.
 */
function walkOption(
  day: Bar5[],
  si: number,
  side: "call" | "put",
  spot: number,
  options: OptionBarsDay,
  p: LaneParams,
  lv: { stop: number; target: number } | null,
  plan?: { history: Bar5[]; fallbackStop?: number; keepStop?: boolean },
): ReplayTrade | null {
  const entryT = day[si]!.t + 5 * 60_000;
  const cands = Object.entries(options)
    .filter(([, o]) => o.type === side && (side === "call" ? o.strike >= spot - 0.5 : o.strike <= spot + 0.5))
    .map(([sym, o]) => ({ sym, ...o, at: o.bars.findIndex((b) => b.t === entryT) }))
    .filter((c) => c.at >= 0 && c.bars[c.at]!.o <= p.priceCap && c.bars[c.at]!.o >= MIN_ENTRY_PRICE)
    .sort((a, b) => Math.abs(a.strike - spot) - Math.abs(b.strike - spot));
  let pick: (typeof cands)[number] | undefined = cands[0];
  let why: string | undefined;
  if (plan && p.horizon !== "swing") {
    // Liquidity plan (liquidity.ts): a high-probability target or no trade; the strike between price and it.
    const sp = planStrike({
      history: plan.history,
      spot,
      side,
      strikes: cands.map((c) => c.strike),
      minutesLeft: p.timeStopMin - nyMinutes(entryT),
      fallbackStop: plan.fallbackStop,
      evidence: tapeEvidence(plan.history, day[si]!),
      tpPct: p.tpPct,
      slPct: p.slPct,
    });
    if ("skip" in sp) return null;
    pick = cands.find((c) => c.strike === sp.strike);
    lv = { stop: plan.keepStop && lv ? lv.stop : sp.stop, target: sp.target };
    why = sp.reason;
  }
  if (!pick) return null;
  const slip = (px: number) => Math.max(COST.minSlip, (px * COST.slipPct) / 100);
  const entry = pick.bars[pick.at]!.o + slip(pick.bars[pick.at]!.o);
  const entryMin = nyMinutes(entryT);
  // Reach chance only applies to same-day expiries (the projection prices to today's close).
  const proj = p.horizon === "0dte" ? projectTakeProfit({ type: side, strike: pick.strike, spot, price: pick.bars[pick.at]!.o, entry, nowMin: entryMin, timeStopMin: p.timeStopMin, tpPct: p.tpPct, slPct: p.slPct }) : null;
  if (proj && p.minReachPct && proj.reachProb * 100 < p.minReachPct) return null;
  const uAt = new Map(day.map((b) => [b.t, b]));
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
    // GenesisFX levels on the underlying: out at this candle's close when its stop or target trades.
    const u = lv ? uAt.get(b.t) : undefined;
    if (lv && u) {
      const hitStop = side === "call" ? u.l <= lv.stop : u.h >= lv.stop;
      const hitTarget = side === "call" ? u.h >= lv.target : u.l <= lv.target;
      if (hitStop || hitTarget) {
        exit = b.c;
        exitMin = m + 5;
        reason = hitStop ? (exit > entry ? "trail" : "stop") : "target";
        break;
      }
    }
    // Trail exactly like GenesisFX (trailing.ts), from the bar's best price.
    best = Math.max(best, b.h);
    const next = optionTrailStop(entry, risk1, best, stopPx, entry * (p.tpPct / 100));
    if (next !== null) stopPx = next;
  }
  exit = Math.max(0, exit - slip(exit));
  const pnlUsd = (exit - entry) * 100 - COST.feesUsd;
  const risk = entry * 100 * (p.slPct / 100);
  return { date: nyDate(entryT), side, contract: pick.sym, strike: pick.strike, entryMin, entry: round2(entry), exit: round2(exit), exitMin, reason, pnlUsd: round2(pnlUsd), r: risk > 0 ? pnlUsd / risk : 0, reachProb: proj ? Math.round(proj.reachProb * 100) / 100 : null, ...(why ? { why } : {}) };
}

const round2 = (n: number) => Math.round(n * 100) / 100;

// ── Swing: daily-chart signal, monthly contracts ───────────────────────────

export function ema(values: number[], n: number): number[] {
  const k = 2 / (n + 1);
  const out: number[] = [];
  values.forEach((v, i) => out.push(i === 0 ? v : v * k + out[i - 1]! * (1 - k)));
  return out;
}

export const SWING = { breakoutDays: 20, trendEma: 50, exitDte: 7 } as const;

/**
 * Swing signal on daily bars at index i: the close breaks the prior 20-day
 * high (calls) or low (puts) in the direction of the 50-day EMA.
 */
export function swingSignal(daily: Bar5[], i: number): { side: "call" | "put"; price: number } | null {
  if (i < SWING.trendEma || i >= daily.length) return null;
  const prior = daily.slice(i - SWING.breakoutDays, i);
  const hi = Math.max(...prior.map((b) => b.h));
  const lo = Math.min(...prior.map((b) => b.l));
  const e = ema(daily.slice(0, i + 1).map((b) => b.c), SWING.trendEma)[i]!;
  const c = daily[i]!.c;
  if (c > hi && c > e) return { side: "call", price: c };
  if (c < lo && c < e) return { side: "put", price: c };
  return null;
}

/** Every swing signal in a daily series (one per breakout day). */
export function swingSignals(daily: Bar5[]): Array<{ i: number; date: string; side: "call" | "put"; price: number }> {
  const out: Array<{ i: number; date: string; side: "call" | "put"; price: number }> = [];
  for (let i = SWING.trendEma; i < daily.length; i++) {
    const s = swingSignal(daily, i);
    if (s) out.push({ i, date: nyDate(daily[i]!.t), ...s });
  }
  return out;
}

/** Calendar days from a to b (YYYY-MM-DD). */
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86_400_000);

/**
 * One swing trade on daily option bars: bought at the open the day after the
 * signal (nearest-to-money contract within the cap), then target, stop and the
 * same trailing as GenesisFX on each day's range; out after holdDays trading
 * days, or when the contract is down to 7 days to expiry.
 */
export function replaySwing(
  signal: { date: string; side: "call" | "put"; price: number },
  options: { [symbol: string]: { strike: number; type: "call" | "put"; expiry: string; bars: Bar5[] } },
  p: LaneParams,
): ReplayTrade | null {
  const cands = Object.entries(options)
    .filter(([, o]) => o.type === signal.side && (signal.side === "call" ? o.strike >= signal.price * 0.995 : o.strike <= signal.price * 1.005))
    .map(([sym, o]) => ({ sym, ...o, at: o.bars.findIndex((b) => nyDate(b.t) > signal.date) }))
    .filter((c) => c.at >= 0 && c.bars[c.at]!.o <= p.priceCap && c.bars[c.at]!.o >= MIN_ENTRY_PRICE)
    .sort((a, b) => Math.abs(a.strike - signal.price) - Math.abs(b.strike - signal.price));
  const pick = cands[0];
  if (!pick) return null;
  const slip = (px: number) => Math.max(COST.minSlip, (px * COST.slipPct) / 100);
  const first = pick.bars[pick.at]!;
  const entry = first.o + slip(first.o);
  const risk1 = entry * (p.slPct / 100);
  let stopPx = entry - risk1;
  let best = entry;
  const tpPx = entry * (1 + p.tpPct / 100);
  let exitBar = pick.bars[pick.bars.length - 1]!;
  let exit = exitBar.c;
  let reason: ReplayTrade["reason"] = "close";
  for (let i = pick.at; i < pick.bars.length; i++) {
    const b = pick.bars[i]!;
    const held = i - pick.at;
    if (held >= p.holdDays || daysBetween(nyDate(b.t), pick.expiry) <= SWING.exitDte) {
      exitBar = b;
      exit = b.o;
      reason = "time";
      break;
    }
    if (b.l <= stopPx) {
      exitBar = b;
      exit = Math.min(stopPx, i > pick.at ? b.o : stopPx);
      reason = stopPx > entry - risk1 + 1e-9 ? "trail" : "stop";
      break;
    }
    if (b.h >= tpPx) {
      exitBar = b;
      exit = Math.max(tpPx, i > pick.at ? b.o : tpPx);
      reason = "target";
      break;
    }
    best = Math.max(best, b.h);
    const next = optionTrailStop(entry, risk1, best, stopPx, entry * (p.tpPct / 100));
    if (next !== null) stopPx = next;
  }
  exit = Math.max(0, exit - slip(exit));
  const pnlUsd = (exit - entry) * 100 - COST.feesUsd;
  const risk = entry * 100 * (p.slPct / 100);
  return {
    date: nyDate(first.t),
    exitDate: nyDate(exitBar.t),
    side: signal.side,
    contract: pick.sym,
    strike: pick.strike,
    entryMin: 9 * 60 + 30,
    entry: round2(entry),
    exit: round2(exit),
    exitMin: 16 * 60,
    reason,
    pnlUsd: round2(pnlUsd),
    r: risk > 0 ? pnlUsd / risk : 0,
    reachProb: null,
  };
}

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
  /**
   * t-statistic of the mean R with same-day trades summed into one observation
   * (edgeMath.ts recordT, guide 06). Optional: records saved before Dec 18 lack it.
   */
  tStat?: number;
  /** Distinct trading days in the record (the t-statistic's sample size). */
  days?: number;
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
    ...(() => {
      const rt = recordT(trades);
      return { tStat: rt.t, days: rt.days };
    })(),
  };
}

export const PROMOTION = {
  /** study → paper */
  backtestMinTrades: 15,
  /** Swings are one position at a time over daily signals: fewer trades per backtest. */
  swingBacktestMinTrades: 8,
  backtestMinWinningWeeks: 0.5,
  /**
   * paper → proven. Guide 06: a short record can be luck, so the paper record needs
   * 10 trades AND a t-statistic of 2 on its mean R, same-day trades counted as one
   * (was 5 trades and a winning week, Dec 18).
   */
  paperMinTrades: 10,
  paperMinT: 2,
  paperMinWeeks: 1,
  paperMinWinningWeeks: 0.6,
  /** retire a paper lane */
  retireAfterTrades: 15,
  /** Both steps also need a real win rate and profit factor (after costs), per horizon. */
  minWinRate: { "0dte": 0.4, day: 0.45, swing: 0.45 } as Record<Horizon, number>,
  minProfitFactor: 1.2,
} as const;

/** UI names for the stages: study → test (paper trading) → active (proven, usable for live). */
export const STAGE_LABEL: Record<"study" | "paper" | "proven" | "retired", string> = { study: "Study", paper: "Test", proven: "Active", retired: "Retired" };

export type Stage = "study" | "paper" | "proven" | "retired";

/** Combined score: paper results take over as they accumulate. */
/** Same weight as the Futures bot gives real trades: the backtest counts as 10 trades, each paper fill as one. */
export function blendedScore(bt: LaneStats | null, paper: LaneStats | null): number {
  const n = paper?.trades ?? 0;
  return ((bt?.score ?? 0) * 10 + (paper?.score ?? 0) * n) / (10 + n);
}

/** Where a lane should be, given its backtest and paper record. */
/** Win rate and profit factor good enough for this horizon? Returns the reason it isn't. */
function qualityGap(st: LaneStats, horizon: Horizon): string | null {
  const wr = PROMOTION.minWinRate[horizon];
  if (st.winRate < wr) return `win rate ${pct(st.winRate)} (needs ${pct(wr)})`;
  if (st.profitFactor !== null && st.profitFactor < PROMOTION.minProfitFactor) return `profit factor ${st.profitFactor.toFixed(2)} (needs ${PROMOTION.minProfitFactor})`;
  return null;
}

export function nextStage(stage: Stage, bt: LaneStats | null, paper: LaneStats | null, recentPaper?: LaneStats | null, horizon: Horizon = "0dte"): { stage: Stage; why: string } {
  if (stage === "retired") return { stage, why: "retired" };
  if (stage === "study") {
    if (!bt) return { stage, why: "waiting for its backtest" };
    const minT = horizon === "swing" ? PROMOTION.swingBacktestMinTrades : PROMOTION.backtestMinTrades;
    if (bt.trades < minT) return { stage: "retired", why: `only ${bt.trades} backtest trades: the rules rarely fire` };
    // Guide 03/08: expected value after costs is the edge, not the win rate (a +150% / −50%
    // lane breaks even at 25% wins). A lane that makes money per trade in its backtest earns a
    // paper test even under the win-rate floor; the floor still gates Active (proven).
    const gap = qualityGap(bt, horizon);
    if (bt.expectancyR > 0 && bt.winningWeeks >= PROMOTION.backtestMinWinningWeeks && (bt.profitFactor === null || bt.profitFactor >= 1)) {
      return { stage: "paper", why: `backtest ${fmtR(bt.expectancyR)} per trade, ${pct(bt.winRate)} wins, ${pct(bt.winningWeeks)} winning weeks: testing it on paper${gap ? ` (probation: ${gap} for Active)` : ""}` };
    }
    if (bt.expectancyR <= 0) return { stage: "retired", why: `backtest ${fmtR(bt.expectancyR)} per trade after costs: no edge` };
    return { stage: "retired", why: `backtest ${fmtR(bt.expectancyR)} per trade, ${pct(bt.winningWeeks)} winning weeks${gap ? `, ${gap}` : ""}` };
  }
  if (!paper || paper.trades === 0) return { stage, why: "0 paper trades so far" };
  if (stage === "proven" && recentPaper && recentPaper.trades >= 10 && recentPaper.expectancyR < 0) return { stage: "paper", why: `last ${recentPaper.trades} paper trades lost ${fmtR(recentPaper.expectancyR)} per trade: back to paper only` };
  if (paper.trades >= PROMOTION.retireAfterTrades && paper.expectancyR < 0) return { stage: "retired", why: `paper ${fmtR(paper.expectancyR)} per trade over ${paper.trades} trades` };
  if (stage === "paper" && paper.trades >= PROMOTION.paperMinTrades && paper.expectancyR > 0 && paper.weeks >= PROMOTION.paperMinWeeks && paper.winningWeeks >= PROMOTION.paperMinWinningWeeks) {
    const gap = qualityGap(paper, horizon);
    if (gap) return { stage, why: `paper ${fmtR(paper.expectancyR)} per trade, but ${gap}: still testing` };
    // Guide 06: count the days, not the trades, and ask whether the record could be luck.
    const t = paper.tStat ?? 0;
    if (t < PROMOTION.paperMinT) return { stage, why: `paper ${fmtR(paper.expectancyR)} per trade over ${paper.days ?? paper.trades} days, t = ${t.toFixed(2)} (needs ${PROMOTION.paperMinT}): could still be luck, still testing` };
    return { stage: "proven", why: `paper ${fmtR(paper.expectancyR)} per trade, ${pct(paper.winRate)} wins, PF ${paper.profitFactor === null ? "∞" : paper.profitFactor.toFixed(2)}, t = ${(paper.tStat ?? 0).toFixed(2)}: active` };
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


// ── SPX 0DTE: modeled option prices (Alpaca has no index option data) ──────

/** SPX strikes are $5 apart; contracts are SPXW (PM-settled weeklies/dailies). */
export const SPX_STRIKE_STEP = 5;
export const SPX_IV_FROM_VIX = ZERO_DTE.ivFromVix;

/** OCC symbol for an SPXW contract. */
export function spxwSymbol(date: string, type: "call" | "put", strike: number): string {
  const [y, m, d] = date.split("-");
  return `SPXW${y!.slice(2)}${m}${d}${type === "call" ? "C" : "P"}${String(Math.round(strike * 1000)).padStart(8, "0")}`;
}

/** Model price of an SPXW 0DTE contract at a time of day (minutes after midnight NY). */
export function spxModelPrice(type: "call" | "put", spot: number, strike: number, nowMin: number, vix: number): number {
  return zeroDtePrice(type, spot, strike, Math.max(0, ZERO_DTE.closeMin - nowMin), (vix / 100) * SPX_IV_FROM_VIX);
}

/**
 * A day of modeled SPXW 0DTE option bars, from SPX 5-minute bars and the prior
 * day's VIX: every strike within ±3% of the open, each bar priced from the
 * index bar's open/high/low/close with the minutes left. The same replay
 * (replayDay) then runs on them as on real option bars.
 */
export function modelOptionsDay(spx: Bar5[], vix: number): OptionBarsDay {
  const day = sessionBars(spx);
  if (!day.length) return {};
  const date = nyDate(day[0]!.t);
  const open = day[0]!.o;
  const lo = Math.floor((open * 0.97) / SPX_STRIKE_STEP) * SPX_STRIKE_STEP;
  const hi = Math.ceil((open * 1.03) / SPX_STRIKE_STEP) * SPX_STRIKE_STEP;
  const out: OptionBarsDay = {};
  for (let k = lo; k <= hi; k += SPX_STRIKE_STEP) {
    for (const type of ["call", "put"] as const) {
      const bars = day.map((b) => {
        const m = nyMinutes(b.t);
        const px = (s: number, mm: number) => spxModelPrice(type, s, k, mm, vix);
        const a = px(b.o, m), z = px(b.c, m + 5);
        const up = px(b.h, m + 2.5), dn = px(b.l, m + 2.5);
        return { t: b.t, o: a, h: Math.max(a, z, up, dn), l: Math.min(a, z, up, dn), c: z };
      });
      out[spxwSymbol(date, type, k)] = { strike: k, type, bars };
    }
  }
  return out;
}
