// Weekly profit goal. The bot's job is to reach the target inside the risk
// rules. Every few minutes it measures pace and projects the week from the
// lanes' proven expectancy; when the projection falls short it ASKS (an admin
// alert + a pending request in Bot World) to trade with more risk. Risk only
// goes up after an explicit approval, never on its own, and never past:
//   - 2x the normal risk per trade,
//   - the 5% hard cap per trade,
//   - a third of the daily loss limit (three straight losers can't trip it).
// More risk never fixes a negative edge, so with no positive expectancy the
// bot says so and suggests a smaller goal instead of asking for more risk.
// Once the goal is met, risk drops to half for the rest of the week to protect it.

import type { LaneStats } from "./pipeline.js";
import { RISK_LIMITS } from "./risk.js";
import { nyClock } from "./sessions.js";

export const GOAL_RULES = {
  maxMultiplier: 2,
  /** Fraction of the daily loss limit one trade may risk after a boost. */
  dailyLossShare: 1 / 3,
  /** Expectancy haircut: backtests overstate, and one position per symbol limits fills. */
  haircut: 0.5,
  /** On track when the projection reaches this share of the target. */
  onTrackShare: 0.95,
  /** Ask again at most this often after a denial. */
  reaskAfterMs: 24 * 3_600_000,
  /** Only ask for a boost at least this much above the current multiplier. */
  minStep: 0.15,
  /** Risk multiplier once the goal is met. */
  protectMultiplier: 0.5,
} as const;

/** Monday of the current trading week, as a New York date. Sunday evening's open belongs to the coming week. */
export function weekStartNY(now: Date): string {
  const ny = new Date(now.toLocaleString("en-US", { timeZone: "America/New_York" }));
  const day = ny.getDay(); // 0 Sun … 6 Sat
  const back = day === 0 ? -1 : day === 6 ? 5 : day - 1; // Sunday → next Monday
  const monday = new Date(ny.getFullYear(), ny.getMonth(), ny.getDate() - back);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${monday.getFullYear()}-${p(monday.getMonth() + 1)}-${p(monday.getDate())}`;
}

// ── Goal windows ────────────────────────────────────────────────────────────

export type GoalWindow = "week" | "2weeks" | "month";
export const GOAL_WINDOWS: GoalWindow[] = ["week", "2weeks", "month"];
export const WINDOW_LABEL: Record<GoalWindow, string> = { week: "this week", "2weeks": "2 weeks", month: "this month" };

/** UTC instant of a wall-clock time in New York. */
export function nyToUtc(y: number, m: number, d: number, hh: number, mm = 0): Date {
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  const asNy = new Date(new Date(guess).toLocaleString("en-US", { timeZone: "America/New_York" }));
  const asUtc = new Date(new Date(guess).toLocaleString("en-US", { timeZone: "UTC" }));
  return new Date(guess + (asUtc.getTime() - asNy.getTime()));
}

/** When a goal set now for this window closes: Friday 17:00 New York (this or next week), or the month's last weekday 17:00. */
export function windowEnd(now: Date, w: GoalWindow): Date {
  const [y, m, d] = weekStartNY(now).split("-").map(Number) as [number, number, number];
  if (w === "week" || w === "2weeks") {
    const fri = new Date(Date.UTC(y, m - 1, d + 4 + (w === "2weeks" ? 7 : 0)));
    return nyToUtc(fri.getUTCFullYear(), fri.getUTCMonth() + 1, fri.getUTCDate(), 17);
  }
  const ny = new Date(now.toLocaleString("en-US", { timeZone: "America/New_York" }));
  const last = new Date(Date.UTC(ny.getFullYear(), ny.getMonth() + 1, 0));
  while (last.getUTCDay() === 0 || last.getUTCDay() === 6) last.setUTCDate(last.getUTCDate() - 1);
  const end = nyToUtc(last.getUTCFullYear(), last.getUTCMonth() + 1, last.getUTCDate(), 17);
  // Already past this month's close: next month's.
  return end.getTime() > now.getTime() ? end : windowEnd(new Date(end.getTime() + 3 * 86_400_000), "month");
}

/** Trading days (Mon–Fri, Friday until 17:00 NY) between now and the deadline, fractional. */
export function tradingDaysUntil(now: Date, end: Date): number {
  const step = 3_600_000;
  let hours = 0;
  for (let t = now.getTime(); t < end.getTime(); t += step) {
    const { minutes, weekday } = nyClock(new Date(t));
    if (weekday >= 1 && weekday <= 4) hours++;
    else if (weekday === 5 && minutes < 17 * 60) hours++;
  }
  return hours / 24;
}

/**
 * Agents' own sizing inside the window, up to the boost you allowed when
 * setting the goal: behind → the multiplier that closes the gap (capped);
 * comfortably ahead → ease back toward 1x; met → protect at half.
 */
export function pacedMultiplier(a: GoalAssessment, current: number, autoMax: number): number {
  if (a.status === "met") return Math.min(current, GOAL_RULES.protectMultiplier);
  if (autoMax <= 1) return current;
  if (a.status === "behind" && a.recommendedMultiplier !== null) return Math.min(autoMax, Math.max(1, a.recommendedMultiplier));
  if (a.status === "on_track" && a.projectedUsd >= a.targetUsd * 1.3) return Math.max(1, Number((current - 0.25).toFixed(2)));
  return current;
}

/** Trading days left this week including today (week closes Friday 17:00 New York), fractional. */
export function tradingDaysLeft(now: Date): number {
  const { minutes, weekday } = nyClock(now);
  const closeMin = 17 * 60;
  if (weekday === 6) return 5; // Saturday: next week
  if (weekday === 0) return 5;
  const todayLeft = weekday === 5 ? Math.max(0, closeMin - minutes) / (24 * 60) : Math.max(0, 24 * 60 - minutes) / (24 * 60);
  return todayLeft + Math.max(0, 5 - weekday);
}

export interface LaneEdge {
  stats: LaneStats | null;
  /** Days of history the stats came from. */
  days: number;
  /** Lane risk per trade at multiplier 1, in % of equity. */
  riskPct: number;
}

/** Expected $/day from the trading lanes: Σ avgR × trades/day × $risk, haircut. */
export function expectedUsdPerDay(lanes: LaneEdge[], equity: number): number {
  let r = 0;
  for (const l of lanes) {
    if (!l.stats || l.days <= 0 || l.stats.trades <= 0) continue;
    const perDay = l.stats.trades / l.days;
    const avgR = l.stats.recentAvgR !== null && l.stats.recentTrades >= 5 ? (l.stats.avgR + l.stats.recentAvgR) / 2 : l.stats.avgR;
    r += avgR * perDay * equity * (l.riskPct / 100);
  }
  return r * GOAL_RULES.haircut;
}

export interface GoalAssessment {
  at: number;
  targetUsd: number;
  progressUsd: number;
  remainingUsd: number;
  daysLeft: number;
  expectedUsdPerDay: number;
  projectedUsd: number;
  status: "met" | "on_track" | "behind" | "no_edge";
  /** Multiplier that would close the gap (capped), when behind. */
  recommendedMultiplier: number | null;
  /** Largest multiplier the risk rules allow. */
  maxMultiplier: number;
  note: string;
}

export function maxAllowedMultiplier(baseRiskPct: number, maxDailyLossPct: number): number {
  if (baseRiskPct <= 0) return 1;
  const capPct = Math.min(RISK_LIMITS.maxRiskPerTradePct, maxDailyLossPct * GOAL_RULES.dailyLossShare);
  return Math.max(1, Math.min(GOAL_RULES.maxMultiplier, capPct / baseRiskPct));
}

export function assessGoal(x: {
  now: Date;
  targetUsd: number;
  startEquity: number;
  equity: number;
  /** At the current multiplier. */
  expectedUsdPerDay: number;
  currentMultiplier: number;
  baseRiskPct: number;
  maxDailyLossPct: number;
  /** Goal deadline; defaults to this Friday's close. */
  endsAt?: Date | null;
}): GoalAssessment {
  const daysLeft = x.endsAt ? tradingDaysUntil(x.now, x.endsAt) : tradingDaysLeft(x.now);
  const by = x.endsAt ? `by ${x.endsAt.toLocaleDateString("en-US", { timeZone: "America/New_York", weekday: "short", month: "short", day: "numeric" })}` : "by Friday's close";
  const progressUsd = x.equity - x.startEquity;
  const remainingUsd = Math.max(0, x.targetUsd - progressUsd);
  const projectedUsd = progressUsd + Math.max(0, x.expectedUsdPerDay) * daysLeft;
  const maxMultiplier = maxAllowedMultiplier(x.baseRiskPct, x.maxDailyLossPct);
  const money = (n: number) => `$${Math.round(n).toLocaleString("en-US")}`;
  const base = { at: x.now.getTime(), targetUsd: x.targetUsd, progressUsd, remainingUsd, daysLeft, expectedUsdPerDay: x.expectedUsdPerDay, projectedUsd, maxMultiplier };

  if (progressUsd >= x.targetUsd) {
    return { ...base, status: "met", recommendedMultiplier: null, note: `Goal met (${money(progressUsd)} of ${money(x.targetUsd)}). Risk drops to half for the rest of the week to protect it.` };
  }
  if (x.expectedUsdPerDay <= 0) {
    return {
      ...base,
      status: "no_edge",
      recommendedMultiplier: null,
      note: `No lane has a positive edge right now, so more risk would only lose faster. ${money(remainingUsd)} to go; consider a smaller goal this week.`,
    };
  }
  if (projectedUsd >= x.targetUsd * GOAL_RULES.onTrackShare) {
    return { ...base, status: "on_track", recommendedMultiplier: null, note: `On track: ${money(progressUsd)} so far, about ${money(projectedUsd)} projected ${by}.` };
  }
  // Multiplier on the per-day expectancy needed to close the gap in the days left.
  const perUnit = x.expectedUsdPerDay / Math.max(0.01, x.currentMultiplier);
  const needed = daysLeft > 0 ? remainingUsd / (perUnit * daysLeft) : Infinity;
  const recommended = Math.min(maxMultiplier, Math.max(1, Math.ceil(needed * 20) / 20));
  const reach = progressUsd + perUnit * recommended * daysLeft;
  return {
    ...base,
    status: "behind",
    recommendedMultiplier: recommended,
    note:
      `Behind: ${money(progressUsd)} so far, about ${money(projectedUsd)} projected vs ${money(x.targetUsd)}. ` +
      (recommended > x.currentMultiplier
        ? `At ${recommended}x risk (${(x.baseRiskPct * recommended).toFixed(2)}% per trade) the projection is about ${money(reach)}${reach < x.targetUsd ? ", still short; the rules cap the boost there" : ""}.`
        : `Already at the most risk the rules allow; the goal may not be reachable this week.`),
  };
}

/** Should the bot ask for more risk now? */
export function shouldRequest(
  a: GoalAssessment,
  currentMultiplier: number,
  last: { status: string | null; requestedAt: Date | null; decidedAt: Date | null; multiplier: number | null },
  now: Date,
): boolean {
  if (a.status !== "behind" || a.recommendedMultiplier === null) return false;
  if (a.recommendedMultiplier < currentMultiplier + GOAL_RULES.minStep) return false;
  if (last.status === "pending" && last.multiplier !== null && Math.abs(last.multiplier - a.recommendedMultiplier) < GOAL_RULES.minStep) return false;
  if (last.status === "denied" && last.decidedAt && now.getTime() - last.decidedAt.getTime() < GOAL_RULES.reaskAfterMs) return false;
  return true;
}
