// 0DTE lab: SPX same-day options, single-leg, entry premium ≤ $2.00.
//
// The study replays recent sessions on real SPX 5-minute prices:
//   direction  15-minute opening range (09:30–09:45 ET) breakout, first 5m close
//              outside the range, entries until the cutoff (default 13:00 ET);
//   strike     the strike closest to the money whose model premium is ≤ the cap
//              (5-point strikes), i.e. the most delta the budget buys;
//   price      Black-Scholes on minutes to the 16:00 close, IV from that day's VIX
//              (a model: free sources have no historical 0DTE option prints);
//   exits      +100% take profit, −50% stop, time stop at 15:30 ET.
// It reports win rate, average return, expectancy per contract, profit factor and
// drawdown, by entry hour and for several price caps, so the cap and the cutoff are
// chosen from numbers, not feel. The live 0DTE agent uses the same rules.

import { blackScholes } from "./greeks.js";

export interface Bar5 {
  /** Bar open, ms. */
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  /** Shares traded (absent for the SPX index). */
  v?: number;
}

export const ZERO_DTE = {
  priceCap: 2.0,
  strikeStep: 5,
  orbMinutes: 15,
  /** Last entry, minutes after midnight ET. */
  entryCutoffMin: 13 * 60,
  takeProfitPct: 100,
  stopPct: -50,
  /** Time stop, minutes after midnight ET. */
  timeStopMin: 15 * 60 + 30,
  closeMin: 16 * 60,
  /** 0DTE IV vs VIX (VIX is 30-day; same-day IV runs a little hotter). */
  ivFromVix: 1.1,
} as const;

/**
 * Intraday time runs on trading minutes: a day's variance is (IV²/252), spread
 * over 390 session minutes. Calendar minutes would make same-day options look
 * ~2.3× too cheap and invent an edge that isn't there.
 */
export const TRADING_MIN_PER_YEAR = 390 * 252;

/** Minutes after midnight in New York for a timestamp. */
const NY_FMT = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const minuteCache = new Map<number, number>();
export function nyMinutes(t: number): number {
  const hit = minuteCache.get(t);
  if (hit !== undefined) return hit;
  if (minuteCache.size > 50_000) minuteCache.clear();
  const p = NY_FMT.formatToParts(new Date(t));
  const m = Number(p.find((x) => x.type === "hour")!.value) * 60 + Number(p.find((x) => x.type === "minute")!.value);
  minuteCache.set(t, m);
  return m;
}
export function nyDate(t: number): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(t));
}

/** Price per share of a 0DTE option with `minutesLeft` to the close. */
export function zeroDtePrice(type: "call" | "put", s: number, k: number, minutesLeft: number, iv: number): number {
  return blackScholes({ type, s, k, t: Math.max(0, minutesLeft) / TRADING_MIN_PER_YEAR, iv, r: 0.04 }).price;
}

/** Closest-to-the-money strike whose premium is ≤ cap (null if even far OTM is over). */
export function pickStrike(type: "call" | "put", s: number, minutesLeft: number, iv: number, cap: number, step: number = ZERO_DTE.strikeStep): { strike: number; premium: number } | null {
  const atm = Math.round(s / step) * step;
  for (let i = 0; i <= 60; i++) {
    const k = type === "call" ? atm + i * step : atm - i * step;
    const p = zeroDtePrice(type, s, k, minutesLeft, iv);
    if (p <= cap && p >= 0.1) return { strike: k, premium: p };
    if (p < 0.1) return null;
  }
  return null;
}

export interface ZTrade {
  date: string;
  side: "call" | "put";
  entryMin: number;
  strike: number;
  entry: number;
  exit: number;
  exitMin: number;
  reason: "target" | "stop" | "time";
  pnlPct: number;
  /** Per contract, USD. */
  pnlUsd: number;
}

/** Regular-session bars of one day. */
export function sessionBars(bars: Bar5[]): Bar5[] {
  return bars.filter((b) => {
    const m = nyMinutes(b.t);
    return m >= 9 * 60 + 30 && m < ZERO_DTE.closeMin;
  });
}

/**
 * First New York minute an options entry may go in: 9:45 ET (8:45 Central),
 * the bots' original start. The 9:55 wait was taken out in Dec 2026.
 * OPTIONS_FIRST_ENTRY_ET ("HH:MM", New York time) moves it.
 */
export const OPTIONS_FIRST_ENTRY_MIN = (() => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(process.env.OPTIONS_FIRST_ENTRY_ET ?? "");
  return m ? Number(m[1]) * 60 + Number(m[2]) : 9 * 60 + 45;
})();

/**
 * First 5m close outside the opening range, before the cutoff. Pure.
 * earliestCloseMin: only candles closing at or after this minute count, so a
 * breakout at the open only triggers if price is still outside the range then.
 */
export function orbSignal(day: Bar5[], entryCutoffMin: number = ZERO_DTE.entryCutoffMin, orbMinutes: number = ZERO_DTE.orbMinutes, earliestCloseMin = 0): { index: number; side: "call" | "put"; price: number; closeMin: number; rangeHigh: number; rangeLow: number } | null {
  const orEnd = 9 * 60 + 30 + orbMinutes;
  const orBars = day.filter((b) => nyMinutes(b.t) < orEnd);
  if (orBars.length < orbMinutes / 5) return null;
  const hi = Math.max(...orBars.map((b) => b.h));
  const lo = Math.min(...orBars.map((b) => b.l));
  for (let i = 0; i < day.length; i++) {
    const b = day[i]!;
    const closeMin = nyMinutes(b.t) + 5;
    if (nyMinutes(b.t) < orEnd) continue;
    if (closeMin < earliestCloseMin) continue;
    if (closeMin > entryCutoffMin) return null;
    const side = b.c > hi ? "call" : b.c < lo ? "put" : null;
    if (side) return { index: i, side, price: b.c, closeMin, rangeHigh: hi, rangeLow: lo };
  }
  return null;
}

/** One session: ORB signal → strike under the cap → exits. Pure. */
export function simulateDay(bars: Bar5[], vix: number, cfg: { priceCap: number; entryCutoffMin: number } = ZERO_DTE): ZTrade | null {
  const day = sessionBars(bars);
  if (day.length < 20) return null;
  const iv = (vix / 100) * ZERO_DTE.ivFromVix;
  const sig = orbSignal(day, cfg.entryCutoffMin, ZERO_DTE.orbMinutes, OPTIONS_FIRST_ENTRY_MIN);
  if (!sig) return null;
  {
    const i = sig.index;
    const b = day[i]!;
    const side = sig.side;
    const closeMin = sig.closeMin;
    const pick = pickStrike(side, b.c, ZERO_DTE.closeMin - closeMin, iv, cfg.priceCap);
    if (!pick) return null;
    // Walk forward bar by bar (using each bar's extreme in our favour/against).
    for (let j = i + 1; j < day.length; j++) {
      const x = day[j]!;
      const m = nyMinutes(x.t) + 5;
      const left = ZERO_DTE.closeMin - m;
      const fav = side === "call" ? x.h : x.l;
      const adv = side === "call" ? x.l : x.h;
      const worst = zeroDtePrice(side, adv, pick.strike, left, iv);
      const best = zeroDtePrice(side, fav, pick.strike, left, iv);
      const stopPx = pick.premium * (1 + ZERO_DTE.stopPct / 100);
      const tpPx = pick.premium * (1 + ZERO_DTE.takeProfitPct / 100);
      // Conservative: if both happen in one bar, count the stop.
      if (worst <= stopPx) return trade(bars, side, closeMin, pick, stopPx, m, "stop");
      if (best >= tpPx) return trade(bars, side, closeMin, pick, tpPx, m, "target");
      if (m >= ZERO_DTE.timeStopMin) return trade(bars, side, closeMin, pick, zeroDtePrice(side, x.c, pick.strike, left, iv), m, "time");
    }
    const last = day[day.length - 1]!;
    return trade(bars, side, closeMin, pick, zeroDtePrice(side, last.c, pick.strike, 0, iv), ZERO_DTE.closeMin, "time");
  }
}

function trade(bars: Bar5[], side: "call" | "put", entryMin: number, pick: { strike: number; premium: number }, exit: number, exitMin: number, reason: ZTrade["reason"]): ZTrade {
  const pnlPct = ((exit - pick.premium) / pick.premium) * 100;
  return { date: nyDate(bars[0]!.t), side, entryMin, strike: pick.strike, entry: Number(pick.premium.toFixed(2)), exit: Number(exit.toFixed(2)), exitMin, reason, pnlPct, pnlUsd: (exit - pick.premium) * 100 };
}

export interface StudyStats {
  trades: number;
  winRate: number;
  avgPnlPct: number;
  expectancyUsd: number;
  profitFactor: number | null;
  maxDrawdownUsd: number;
  avgEntry: number;
}

export function stats(trades: ZTrade[]): StudyStats {
  const n = trades.length;
  const wins = trades.filter((t) => t.pnlUsd > 0);
  const gross = wins.reduce((a, t) => a + t.pnlUsd, 0);
  const loss = -trades.filter((t) => t.pnlUsd < 0).reduce((a, t) => a + t.pnlUsd, 0);
  let eq = 0;
  let peak = 0;
  let dd = 0;
  for (const t of trades) {
    eq += t.pnlUsd;
    peak = Math.max(peak, eq);
    dd = Math.max(dd, peak - eq);
  }
  return {
    trades: n,
    winRate: n ? wins.length / n : 0,
    avgPnlPct: n ? trades.reduce((a, t) => a + t.pnlPct, 0) / n : 0,
    expectancyUsd: n ? (gross - loss) / n : 0,
    profitFactor: loss > 0 ? gross / loss : gross > 0 ? null : 0,
    maxDrawdownUsd: dd,
    avgEntry: n ? trades.reduce((a, t) => a + t.entry, 0) / n : 0,
  };
}

export interface Study {
  at: number;
  days: number;
  model: string;
  base: StudyStats;
  byEntryHour: Record<string, StudyStats>;
  byCap: Record<string, StudyStats>;
  byCutoff: Record<string, StudyStats>;
  byExit: Record<string, number>;
  recent: ZTrade[];
  verdict: string;
}

/** Runs the study over sessions (bars grouped by NY date) with that day's VIX. Pure. */
export function runStudy(sessions: Array<{ date: string; bars: Bar5[]; vix: number }>): Study {
  const base = sessions.map((s) => simulateDay(s.bars, s.vix)).filter((t): t is ZTrade => t !== null);
  const byEntryHour: Record<string, StudyStats> = {};
  for (const h of [9, 10, 11, 12]) {
    const sub = base.filter((t) => Math.floor(t.entryMin / 60) === h);
    if (sub.length) byEntryHour[`${h}:00–${h}:59`] = stats(sub);
  }
  const byCap: Record<string, StudyStats> = {};
  for (const cap of [0.75, 1, 1.5, 2, 3]) {
    byCap[`≤ $${cap.toFixed(2)}`] = stats(sessions.map((s) => simulateDay(s.bars, s.vix, { priceCap: cap, entryCutoffMin: ZERO_DTE.entryCutoffMin })).filter((t): t is ZTrade => t !== null));
  }
  const byCutoff: Record<string, StudyStats> = {};
  for (const cut of [10 * 60 + 30, 11 * 60 + 30, 13 * 60, 14 * 60 + 30]) {
    const label = `${Math.floor(cut / 60)}:${String(cut % 60).padStart(2, "0")}`;
    byCutoff[`entries until ${label}`] = stats(sessions.map((s) => simulateDay(s.bars, s.vix, { priceCap: ZERO_DTE.priceCap, entryCutoffMin: cut })).filter((t): t is ZTrade => t !== null));
  }
  const byExit = { target: 0, stop: 0, time: 0 } as Record<string, number>;
  for (const t of base) byExit[t.reason]++;
  const b = stats(base);
  const verdict =
    b.trades < 15
      ? `Only ${b.trades} trades in ${sessions.length} sessions: too few to judge.`
      : b.expectancyUsd > 0 && (b.profitFactor === null || b.profitFactor >= 1.2)
        ? `Positive in the model: ${(b.winRate * 100).toFixed(0)}% wins, ${b.expectancyUsd >= 0 ? "+" : ""}$${b.expectancyUsd.toFixed(0)} per contract per trade, PF ${b.profitFactor === null ? "∞" : b.profitFactor.toFixed(2)}.`
        : `Not profitable in the model: ${(b.winRate * 100).toFixed(0)}% wins, $${b.expectancyUsd.toFixed(0)} per contract per trade. Keep 0DTE in propose mode or off.`;
  return {
    at: Date.now(),
    days: sessions.length,
    model: "Black-Scholes on real SPX 5-minute prices, IV = 1.1 × that day's VIX; 15-min ORB entries; +100% / −50% / 15:30 exits. A model, not real 0DTE fills: real spreads and skew make results worse.",
    base: b,
    byEntryHour,
    byCap,
    byCutoff,
    byExit,
    recent: base.slice(-12),
    verdict,
  };
}
