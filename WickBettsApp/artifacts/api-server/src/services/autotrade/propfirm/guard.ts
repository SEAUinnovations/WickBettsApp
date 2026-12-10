// The prop guard: turns a Lucid rule set plus the account's live numbers
// into what the bot may do right now. Pure (no DB, no broker); the runner
// feeds it and obeys it, the app shows the same numbers.
//
// Lucid's rules are the outer wall. The bot keeps its own tighter wall inside
// it so a fast market or a slow fill can't push the account over:
//   - stops for the day at 80% of the daily loss limit, and keeps 15% of the
//     Max Loss Limit as a cushion that is never risked;
//   - open risk (all stops hit together, see quant.portfolioRisk) never
//     exceeds what is left of that budget;
//   - flat by 4:40 PM ET (Lucid closes at 4:45), no new trades after 4:00 PM;
//   - every trade is held at least minHoldSec (default 2 minutes) before it
//     may take profit or trail into profit: Lucid flags accounts where more
//     than half the profit comes from trades held 5 seconds or less;
//   - no hyper-trading: a few entries a day, spaced apart, and order changes
//     rate-limited (Lucid bans HFT without a number, so the bot stays far off);
//   - never long and short the same group of correlated markets at once,
//     across every account and bot (Lucid bans hedging, even across firms);
//   - stops adding risk once the day reaches its profit cap, so one big day
//     can't break the consistency rule, and once the goal is reached.

import type { PropRuleSet } from "./lucid.js";
import { CORR_GROUP, consistencyCap, consistencyPct, microscalpShare, minDaysFor, portfolioRisk, type ExposureLeg } from "./quant.js";

export const SAFETY = {
  /** Bot stops for the day at this share of the DLL. */
  dllUse: 0.8,
  /** Share of the MLL amount never put at risk (EOD drawdown). */
  mllCushion: 0.15,
  /** Intraday drawdown trails real-time highs the bot only samples each minute: bigger cushion. */
  mllCushionIntraday: 0.25,
  /** Stop new trades at this share of the consistency cap. */
  capUse: 0.85,
  /** No new entries after this ET time; flatten from this ET time (Lucid: 16:45). */
  lastEntryEt: "16:00",
  flattenEt: "16:40",
  /** Session reopens at 18:00 ET. */
  reopenEt: "18:00",
  minHoldSecDefault: 120,
  /** Never below this, whatever the account setting (Lucid's line is 5 s). */
  minHoldSecFloor: 10,
  maxEntriesPerDay: 6,
  minEntryGapMin: 10,
  /** Broker order changes per minute per account. */
  maxActionsPerMin: 6,
  /** LucidDaily funded: no entries this long before/after high-impact USD news; flat 3 min before. */
  newsNoEntryBeforeMin: 15,
  newsNoEntryAfterMin: 5,
  newsFlatBeforeMin: 3,
  /** Alert when the account hasn't closed a trade in this many days (Lucid deletes at 30). */
  inactivityWarnDays: 21,
  /** Days a plan without a consistency rule spreads its goal over (sets its daily target). */
  targetDays: 5,
  /** Owner's rule for every bot: once a trade is this share of the way to its target, the stop is at least break-even. */
  breakEvenAt: 0.2,
} as const;

/**
 * Exchange early closes (ET date → close time ET). CME equity and metals close
 * early around US holidays; Lucid says be flat before the market closes.
 * Check CME's holiday calendar each year and add dates here.
 */
export const EARLY_CLOSE_ET: Record<string, string> = {
  "2026-11-27": "13:15",
  "2026-12-24": "13:15",
  "2027-07-02": "13:15",
  "2027-11-26": "13:15",
  "2027-12-24": "13:15",
};

// ── Time (US Eastern, DST-aware) ────────────────────────────────────────────

const etFmt = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short", hourCycle: "h23" });

export function etParts(ms: number): { date: string; min: number; weekday: number } {
  const p = Object.fromEntries(etFmt.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  const wd = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(p.weekday!);
  return { date: `${p.year}-${p.month}-${p.day}`, min: Number(p.hour) * 60 + Number(p.minute), weekday: wd };
}

const hm = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));

function addDays(date: string, n: number): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Lucid's trading day: a session runs 6:00 PM ET to 4:45 PM ET and belongs to the day it ends. */
export function tradingDateOf(ms: number): string {
  const { date, min, weekday } = etParts(ms);
  let d = min >= hm(SAFETY.reopenEt) ? addDays(date, 1) : date;
  // Friday evening and Saturday belong to Monday's session.
  const wd = (weekday + (min >= hm(SAFETY.reopenEt) ? 1 : 0)) % 7;
  if (wd === 6) d = addDays(d, 2);
  else if (wd === 0) d = addDays(d, 1);
  return d;
}

export type Window = "open" | "no_new_entries" | "flatten" | "closed";

/** Where we are in Lucid's day. */
export function marketWindow(ms: number): { window: Window; flatByEt: string } {
  const { date, min, weekday } = etParts(ms);
  const early = EARLY_CLOSE_ET[date];
  const closeMin = early ? hm(early) : hm("16:45");
  const flattenMin = early ? closeMin - 10 : hm(SAFETY.flattenEt);
  const lastEntryMin = early ? closeMin - 45 : hm(SAFETY.lastEntryEt);
  const reopen = hm(SAFETY.reopenEt);
  const flatByEt = early ?? "16:45";
  // Weekend: Friday after the close through Sunday 6 PM.
  if (weekday === 6 || (weekday === 0 && min < reopen) || (weekday === 5 && min >= flattenMin)) return { window: weekday === 5 && min < closeMin ? "flatten" : "closed", flatByEt };
  if (min >= flattenMin && min < closeMin) return { window: "flatten", flatByEt };
  if (min >= closeMin && min < reopen) return { window: "closed", flatByEt };
  if (min >= lastEntryMin && min < flattenMin) return { window: "no_new_entries", flatByEt };
  return { window: "open", flatByEt };
}

// ── State ───────────────────────────────────────────────────────────────────

export interface PropState {
  startBalance: number;
  /** Highest balance at a session close (EOD drawdown). */
  peakEodBalance: number;
  /** Highest equity seen intraday (intraday drawdown). */
  peakIntradayEquity: number;
  /** Lucid trading date the day numbers below belong to. */
  tradingDate: string | null;
  dayStartBalance: number;
  /** Closed days of the current cycle (eval: since start; funded: since last payout). */
  days: Array<{ date: string; pnl: number }>;
  /** Closed profit at the start of this payout cycle (funded). */
  cycleStartBalance: number;
  payouts: number;
  /** Flex: after a payout the MLL sits at the locked level. */
  mllLocked: boolean;
  /** Entry times (ms), last two days. */
  entries: number[];
  /** Broker order changes (ms), last few minutes. */
  actions: number[];
  /** Closed trades: hold seconds and $ result (last 300). */
  holds: Array<{ sec: number; pnl: number; at: number }>;
  lastClosedAt: number | null;
  /** The bot stopped itself for this trading date. */
  stoppedFor: { date: string; reason: string } | null;
  /** When the goal-reached alert went out (dedupe); entries stop while the goal stays reached. */
  goalReachedAt: number | null;
  /** The runner's open-trade records, so a restart can finish holds and trails (runner.ts). */
  open?: unknown[];
}

export function initialState(rules: PropRuleSet, balance?: number): PropState {
  const b = balance ?? rules.startBalance;
  return {
    startBalance: rules.startBalance,
    peakEodBalance: Math.max(rules.startBalance, b),
    peakIntradayEquity: Math.max(rules.startBalance, b),
    tradingDate: null,
    dayStartBalance: b,
    days: [],
    cycleStartBalance: rules.phase === "funded" ? b : rules.startBalance,
    payouts: 0,
    mllLocked: false,
    entries: [],
    actions: [],
    holds: [],
    lastClosedAt: null,
    stoppedFor: null,
    goalReachedAt: null,
  };
}

/** New trading day: close yesterday at its last balance (the bot is flat by then). */
export function rollDay(state: PropState, nowMs: number, balance: number): { state: PropState; closed: { date: string; pnl: number } | null } {
  const today = tradingDateOf(nowMs);
  if (state.tradingDate === today) return { state, closed: null };
  const s = { ...state, days: [...state.days], entries: state.entries.filter((t) => nowMs - t < 2 * 86_400_000) };
  let closed: { date: string; pnl: number } | null = null;
  if (s.tradingDate) {
    const pnl = balance - s.dayStartBalance;
    // Days with no trading don't count as trading days.
    if (Math.abs(pnl) >= 0.01) {
      closed = { date: s.tradingDate, pnl };
      s.days.push(closed);
    }
    s.peakEodBalance = Math.max(s.peakEodBalance, balance);
  }
  s.tradingDate = today;
  s.dayStartBalance = balance;
  if (s.stoppedFor && s.stoppedFor.date !== today) s.stoppedFor = null;
  return { state: s, closed };
}

/**
 * A payout was paid: new cycle, MLL locked (Lucid moves it to the locked level).
 * The withdrawal isn't a trading loss: the day's start, the cycle start and
 * the peaks drop by the amount, so today's P&L and the drawdown stay right
 * once Lucid takes it off the balance.
 */
export function recordPayout(state: PropState, amount: number): PropState {
  const a = Math.max(0, amount);
  return {
    ...state,
    payouts: state.payouts + 1,
    mllLocked: true,
    days: [],
    dayStartBalance: state.dayStartBalance - a,
    cycleStartBalance: state.dayStartBalance - a,
    peakEodBalance: Math.max(state.startBalance, state.peakEodBalance - a),
    peakIntradayEquity: Math.max(state.startBalance, state.peakIntradayEquity - a),
    goalReachedAt: null,
  };
}

// ── Status ──────────────────────────────────────────────────────────────────

export interface PropStatus {
  balance: number;
  equity: number;
  /** Max Loss Limit level now and the room above it. */
  mll: number;
  mllLocked: boolean;
  roomToMll: number;
  /** Lucid's DLL today (null = none). */
  dll: number | null;
  dayPnl: number;
  /** What the bot may still lose today (its own wall, inside Lucid's). */
  lossBudget: number;
  /** Bot stops for the day when this reaches 0. */
  stopForDay: string | null;
  /** Profit of the eval / payout cycle and its goal. */
  profit: number;
  goal: number;
  goalLabel: string;
  /** Consistency now (largest day ÷ total, today included) and the limit. */
  consistency: number | null;
  consistencyLimit: number | null;
  /** Most the day should make: the consistency cap or the plan's daily target. */
  dayCap: number | null;
  /** true when dayCap is a consistency cap (new entries stop at 85% of it). */
  capIsConsistency: boolean;
  /** Max micros allowed now (scaling plan / max size). */
  maxMicros: number;
  tradingDays: number;
  minDays: number;
  qualifyingDays: number | null;
  goalReached: boolean;
  microscalpShare: number;
  inactiveDays: number | null;
  window: Window;
  flatByEt: string;
}

function goalOf(rules: PropRuleSet, state: PropState): { goal: number; label: string } {
  if (rules.phase === "eval") return { goal: rules.profitTarget ?? 0, label: "Profit target" };
  const p = rules.payout!;
  return { goal: state.payouts === 0 ? p.goalProfit.first : p.goalProfit.later, label: state.payouts === 0 ? "First payout" : `Payout ${state.payouts + 1}` };
}

export function mllLevel(rules: PropRuleSet, state: PropState): { level: number; locked: boolean } {
  const peak = rules.mll.type === "intraday" ? Math.max(state.peakIntradayEquity, state.peakEodBalance) : state.peakEodBalance;
  const locked = state.mllLocked || peak >= rules.mll.trailUntil;
  return { level: locked ? rules.mll.lockedAt : Math.min(peak - rules.mll.amount, rules.mll.lockedAt), locked };
}

export function dllToday(rules: PropRuleSet, state: PropState): number | null {
  if (!rules.dll) return null;
  const fixed = rules.dll.fixed;
  if (rules.dll.scalingPctOfPeakProfit !== null && state.peakEodBalance > rules.mll.trailUntil) {
    return Math.max(fixed ?? 0, rules.dll.scalingPctOfPeakProfit * (state.peakEodBalance - rules.startBalance));
  }
  return fixed;
}

export function maxMicrosNow(rules: PropRuleSet, state: PropState): number {
  let minis = rules.maxMinis;
  if (rules.scaling) {
    // Scaling uses closed profit, updated at the session end.
    const closedProfit = state.dayStartBalance - rules.startBalance;
    minis = rules.scaling.filter((t) => closedProfit >= t.fromProfit).at(-1)?.minis ?? rules.scaling[0]!.minis;
  }
  return minis * 10;
}

/** $ of the MLL amount the bot never risks. */
export function cushionOf(rules: PropRuleSet): number {
  return (rules.mll.type === "intraday" ? SAFETY.mllCushionIntraday : SAFETY.mllCushion) * rules.mll.amount;
}

export function status(rules: PropRuleSet, state: PropState, live: { balance: number; equity: number; nowMs: number }): PropStatus {
  const { level, locked } = mllLevel(rules, { ...state, peakIntradayEquity: Math.max(state.peakIntradayEquity, live.equity) });
  const dll = dllToday(rules, state);
  const dayPnl = live.equity - state.dayStartBalance;
  const dayLoss = Math.max(0, -dayPnl);
  const roomToMll = live.equity - level;
  const dllLeft = dll === null ? Infinity : SAFETY.dllUse * dll - dayLoss;
  const mllLeft = roomToMll - cushionOf(rules);
  const lossBudget = Math.max(0, Math.min(dllLeft, mllLeft));
  const { goal, label } = goalOf(rules, state);
  const base = rules.phase === "eval" ? rules.startBalance : state.cycleStartBalance;
  const banked = state.dayStartBalance - base;
  const profit = live.equity - base;
  const dayPnls = [...state.days.map((d) => d.pnl), ...(Math.abs(dayPnl) >= 0.01 ? [dayPnl] : [])];
  const c = rules.consistencyPct;
  const cap = consistencyCap(c, goal, banked);
  const dayCap = cap ?? Math.max(rules.payout?.minDayProfit ?? 0, goal / SAFETY.targetDays);
  const minDays = Math.max(rules.minDays ?? 1, minDaysFor(c), rules.payout?.qualifyingDays ?? 1);
  const qual = rules.payout?.minDayProfit ? state.days.filter((d) => d.pnl >= rules.payout!.minDayProfit!).length : null;
  const cons = consistencyPct(dayPnls);
  const closedDays = state.days.length;
  const goalReached =
    (profit >= goal && (c === null || (cons !== null && cons <= c)) && closedDays + (Math.abs(dayPnl) >= 0.01 ? 1 : 0) >= minDays && (qual === null || qual >= (rules.payout?.qualifyingDays ?? 0)));
  let stopForDay: string | null = state.stoppedFor?.date === state.tradingDate ? state.stoppedFor.reason : null;
  if (!stopForDay && lossBudget <= 0) {
    stopForDay =
      dllLeft <= mllLeft
        ? `Day loss $${dayLoss.toFixed(0)} reached the bot's stop (80% of Lucid's $${dll!.toFixed(0)} daily loss limit)`
        : `Only $${Math.max(0, roomToMll).toFixed(0)} left above the Max Loss Limit ($${level.toFixed(0)}); the bot keeps a $${cushionOf(rules).toFixed(0)} cushion`;
  }
  const w = marketWindow(live.nowMs);
  return {
    balance: live.balance,
    equity: live.equity,
    mll: level,
    mllLocked: locked,
    roomToMll,
    dll,
    dayPnl,
    lossBudget,
    stopForDay,
    profit,
    goal,
    goalLabel: label,
    consistency: cons,
    consistencyLimit: c,
    dayCap,
    capIsConsistency: cap !== null,
    maxMicros: maxMicrosNow(rules, state),
    tradingDays: closedDays,
    minDays,
    qualifyingDays: qual,
    goalReached,
    microscalpShare: microscalpShare(state.holds, rules.microscalp.holdSec),
    inactiveDays: state.lastClosedAt ? Math.floor((live.nowMs - state.lastClosedAt) / 86_400_000) : null,
    window: w.window,
    flatByEt: w.flatByEt,
  };
}

// ── Entry check ─────────────────────────────────────────────────────────────

export interface OpenLeg extends ExposureLeg {
  micros: number;
}

export interface DeskLeg {
  market: string;
  dir: 1 | -1;
  /** Who holds it (another prop account, GenesisFX, options…). */
  who: string;
}

export interface EntryCandidate extends OpenLeg {
  nowMs: number;
}

export interface EntryContext {
  /** This account's open trades. */
  open: OpenLeg[];
  /** Everyone else's positions (all bots, all accounts). */
  desk: DeskLeg[];
  /** A high-impact USD event near now, if any (ms). */
  newsAt: number | null;
  maxEntriesPerDay: number;
}

export function checkEntry(rules: PropRuleSet, state: PropState, st: PropStatus, cand: EntryCandidate, ctx: EntryContext): { ok: true } | { ok: false; reason: string } {
  const no = (reason: string) => ({ ok: false as const, reason });
  if (st.goalReached) return no(`${st.goalLabel} reached ($${st.profit.toFixed(0)} of $${st.goal.toFixed(0)}): no new trades. ${rules.phase === "eval" ? "Lucid upgrades the account in 5–30 minutes; then set its phase to funded." : "Request the payout, then record it here."}`);
  if (st.stopForDay) return no(`Stopped for today: ${st.stopForDay}`);
  if (st.window !== "open") return no(st.window === "closed" ? "Market closed for Lucid (reopens 6:00 PM ET)" : `Past the bot's last entry time (flat by ${st.flatByEt} ET)`);
  if (ctx.newsAt !== null) {
    const before = ctx.newsAt - cand.nowMs;
    if (before <= SAFETY.newsNoEntryBeforeMin * 60_000 && before >= -SAFETY.newsNoEntryAfterMin * 60_000) {
      return no(`High-impact USD news at ${new Date(ctx.newsAt).toISOString().slice(11, 16)} UTC: ${rules.newsIsHardBreach ? "trading it breaches LucidDaily funded" : "no entries around red-folder news"}`);
    }
  }
  const today = state.entries.filter((t) => tradingDateOf(t) === state.tradingDate);
  const maxE = Math.min(ctx.maxEntriesPerDay, SAFETY.maxEntriesPerDay);
  if (today.length >= maxE) return no(`${today.length} entries today (limit ${maxE}): no hyper-trading`);
  const last = state.entries.length ? Math.max(...state.entries) : null;
  if (last !== null && cand.nowMs - last < SAFETY.minEntryGapMin * 60_000) {
    return no(`Last entry ${Math.round((cand.nowMs - last) / 60_000)} min ago: entries are spaced at least ${SAFETY.minEntryGapMin} min apart`);
  }
  if (st.dayCap !== null) {
    const stopAt = st.capIsConsistency ? SAFETY.capUse * st.dayCap : 1.5 * st.dayCap;
    if (st.dayPnl >= stopAt) {
      return no(
        st.capIsConsistency
          ? `Today is +$${st.dayPnl.toFixed(0)}, at the consistency cap ($${stopAt.toFixed(0)} of $${st.dayCap.toFixed(0)}): a bigger day would break Lucid's ${Math.round(rules.consistencyPct! * 100)}% rule`
          : `Today is +$${st.dayPnl.toFixed(0)}, past 1.5× the daily target ($${st.dayCap.toFixed(0)}): protecting the day`,
      );
    }
  }
  const group = CORR_GROUP[cand.market] ?? cand.market;
  const opposite = ctx.desk.find((d) => (CORR_GROUP[d.market] ?? d.market) === group && d.dir !== cand.dir);
  if (opposite) return no(`${opposite.who} is ${opposite.dir === 1 ? "long" : "short"} ${opposite.market}: a ${cand.dir === 1 ? "long" : "short"} ${cand.market} would hedge correlated markets, which Lucid bans across accounts and firms`);
  const sameGroup = ctx.open.find((o) => (CORR_GROUP[o.market] ?? o.market) === group);
  if (sameGroup) return no(`Already holding ${sameGroup.market} on this account: one trade per group of correlated markets`);
  const micros = ctx.open.reduce((a, o) => a + o.micros, 0) + cand.micros;
  if (micros > st.maxMicros) return no(`${micros} micros would exceed the account's max of ${st.maxMicros} (${st.maxMicros / 10} minis)`);
  const legs = [...ctx.open, cand];
  const pr = portfolioRisk(legs);
  const worst = legs.reduce((a, l) => a + l.riskUsd, 0);
  if (pr > st.lossBudget) return no(`Open risk would be $${pr.toFixed(0)} (correlation-weighted) with $${st.lossBudget.toFixed(0)} left in today's loss budget`);
  if (worst > st.roomToMll - cushionOf(rules)) return no(`If every stop hit, the account would be $${(st.roomToMll - worst).toFixed(0)} above the MLL: too close`);
  return { ok: true };
}

/** The day's remaining room under its profit stop (for trimming size near the cap). */
export function capRoom(st: PropStatus): number | null {
  if (st.dayCap === null) return null;
  const stopAt = st.capIsConsistency ? SAFETY.capUse * st.dayCap : 1.5 * st.dayCap;
  return Math.max(0, stopAt - st.dayPnl);
}

/** Rate limit on broker order changes (trail moves, target sets). */
export function canAct(state: PropState, nowMs: number): boolean {
  return state.actions.filter((t) => nowMs - t < 60_000).length < SAFETY.maxActionsPerMin;
}

export function noteAction(state: PropState, nowMs: number): PropState {
  return { ...state, actions: [...state.actions.filter((t) => nowMs - t < 120_000), nowMs] };
}

// ── Hold rule ───────────────────────────────────────────────────────────────

export function holdSecFor(setting: number | null | undefined): number {
  const v = Number(setting);
  return Math.max(SAFETY.minHoldSecFloor, Number.isFinite(v) && v > 0 ? v : SAFETY.minHoldSecDefault);
}

/**
 * Where the take-profit sits while the hold runs: parked far away (still a
 * linked OCO leg, so it cancels with the stop) and moved to the real target
 * when the hold ends.
 */
export function parkedTarget(side: "buy" | "sell", entry: number, stopDist: number, target: number): number {
  const dir = side === "buy" ? 1 : -1;
  const real = Math.abs(target - entry);
  return entry + dir * Math.max(real * 3, stopDist * 8);
}

/**
 * The trailing stop during the hold: it may tighten toward entry but never
 * into profit (a stop-out in profit before the hold ends would be a quick win).
 */
export function holdSafeStop(side: "buy" | "sell", entry: number, proposed: number): number {
  return side === "buy" ? Math.min(proposed, entry) : Math.max(proposed, entry);
}

/**
 * The break-even rule: once the best price is SAFETY.breakEvenAt (20%) of the
 * way to the target, the stop goes to at least entry (+ `plus`, e.g. a tick
 * for costs, after the hold). Null when it doesn't apply or the stop is
 * already there.
 */
export function breakEvenStop(side: "buy" | "sell", entry: number, targetDist: number, best: number, stop: number, plus = 0): number | null {
  if (!(targetDist > 0)) return null;
  const dir = side === "buy" ? 1 : -1;
  if (dir * (best - entry) < SAFETY.breakEvenAt * targetDist) return null;
  const be = entry + dir * plus;
  return dir * (be - stop) > 0 ? be : null;
}

/** Plain-words trade plan for alerts: entry, stop, how it trails, target. */
export function orderPreview(p: { side: "buy" | "sell"; qty: number; contract: string; entry: number; stop: number; strategyStop: number; target: number; rr: number; holdSec: number; riskUsd: number }): string {
  const beDist = SAFETY.breakEvenAt * Math.abs(p.target - p.entry);
  const be = p.side === "buy" ? p.entry + beDist : p.entry - beDist;
  return [
    `${p.side.toUpperCase()} ${p.qty} ${p.contract}`,
    `entry ~${p.entry}`,
    `stop ${p.stop}${p.stop !== p.strategyStop ? ` (safety; ${p.strategyStop} after the hold)` : ""}, risking ~$${p.riskUsd.toFixed(0)}`,
    `trail: from the first profit, 1R behind the best price; break-even once price reaches ${Number(be.toFixed(4))} (20% to target); 0.75R behind from +2R; never into profit during the ${p.holdSec}s hold`,
    `target ${p.target} (1:${p.rr}), set when the hold ends`,
  ].join(" · ");
}
