// Live-unlock standards for the options bot. Real-money options orders
// (Robinhood) stay locked for a horizon until its paper record on Alpaca meets
// every standard below. The numbers are deliberately realistic, not perfect:
// options strategies win often less than half the time, so what matters is a
// positive expectancy after costs, steady weeks, a bounded drawdown, enough
// trades to trust, recent results that still hold up, and orders that fill.
// Pure. Tested in liveReadiness.test.ts.

export type Horizon = "0dte" | "day" | "swing";

export interface Standards {
  /** Closed paper trades. */
  minTrades: number;
  /** Calendar weeks with at least one trade. */
  minWeeks: number;
  /** Average result per trade, in R (risk = entry × stop %), after costs. */
  minExpectancyR: number;
  /** Gross wins / gross losses. */
  minProfitFactor: number;
  /** Share of weeks that made money. */
  minWinningWeeks: number;
  /** Worst peak-to-trough run, in R. */
  maxDrawdownR: number;
  /** The most recent trades on their own must not be losing. */
  recentTrades: number;
  /** Best single week as a share of total profit (not one lucky week). */
  maxBestWeekShare: number;
  /** Paper entries that actually filled at the limit. */
  minFillRate: number;
}

export const STANDARDS: Record<Horizon, Standards> = {
  // One trade a day at most: 40 trades is about two months of sessions.
  "0dte": { minTrades: 40, minWeeks: 6, minExpectancyR: 0.1, minProfitFactor: 1.25, minWinningWeeks: 0.6, maxDrawdownR: 8, recentTrades: 20, maxBestWeekShare: 0.5, minFillRate: 0.8 },
  day: { minTrades: 30, minWeeks: 6, minExpectancyR: 0.1, minProfitFactor: 1.3, minWinningWeeks: 0.6, maxDrawdownR: 8, recentTrades: 15, maxBestWeekShare: 0.5, minFillRate: 0.8 },
  // Swings take days each: fewer trades, but more weeks and a higher bar per trade.
  swing: { minTrades: 20, minWeeks: 10, minExpectancyR: 0.15, minProfitFactor: 1.4, minWinningWeeks: 0.55, maxDrawdownR: 6, recentTrades: 10, maxBestWeekShare: 0.5, minFillRate: 0.8 },
};

export interface Check {
  key: keyof Standards;
  label: string;
  need: string;
  have: string;
  ok: boolean;
}

export interface Readiness {
  horizon: Horizon;
  ready: boolean;
  checks: Check[];
  /** One line: what's left, or that it's unlocked. */
  summary: string;
  /** 0–1: share of checks passed. */
  progress: number;
}

function weekOf(date: string): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  return d.toISOString().slice(0, 10);
}

const pct = (x: number) => `${Math.round(x * 100)}%`;
const r = (x: number) => `${x >= 0 ? "+" : ""}${x.toFixed(2)}R`;

/**
 * trades: closed paper trades in date order (pnl after costs, r = pnl / risk).
 * entries: paper entries sent (attempted) and how many filled.
 */
export function assessReadiness(horizon: Horizon, trades: Array<{ date: string; pnlUsd: number; r: number }>, entries: { attempted: number; filled: number }, standards: Standards = STANDARDS[horizon]): Readiness {
  const s = standards;
  const t = [...trades].sort((a, b) => a.date.localeCompare(b.date));
  const n = t.length;
  const expR = n ? t.reduce((a, x) => a + x.r, 0) / n : 0;
  const gross = t.filter((x) => x.pnlUsd > 0).reduce((a, x) => a + x.pnlUsd, 0);
  const loss = -t.filter((x) => x.pnlUsd < 0).reduce((a, x) => a + x.pnlUsd, 0);
  const pf = loss > 0 ? gross / loss : gross > 0 ? Infinity : 0;
  const byWeek = new Map<string, number>();
  for (const x of t) byWeek.set(weekOf(x.date), (byWeek.get(weekOf(x.date)) ?? 0) + x.pnlUsd);
  const weekly = [...byWeek.values()];
  const winningWeeks = weekly.length ? weekly.filter((w) => w > 0).length / weekly.length : 0;
  const total = gross - loss;
  const bestShare = total > 0 && weekly.length ? Math.max(...weekly) / total : 1;
  let eq = 0;
  let peak = 0;
  let dd = 0;
  for (const x of t) {
    eq += x.r;
    peak = Math.max(peak, eq);
    dd = Math.max(dd, peak - eq);
  }
  const recent = t.slice(-s.recentTrades);
  const recentR = recent.length ? recent.reduce((a, x) => a + x.r, 0) / recent.length : 0;
  const fill = entries.attempted ? entries.filled / entries.attempted : 0;

  const checks: Check[] = [
    { key: "minTrades", label: "Paper trades", need: `≥ ${s.minTrades}`, have: String(n), ok: n >= s.minTrades },
    { key: "minWeeks", label: "Weeks traded", need: `≥ ${s.minWeeks}`, have: String(weekly.length), ok: weekly.length >= s.minWeeks },
    { key: "minExpectancyR", label: "Average per trade (after costs)", need: `≥ ${r(s.minExpectancyR)}`, have: n ? r(expR) : "–", ok: n > 0 && expR >= s.minExpectancyR },
    { key: "minProfitFactor", label: "Profit factor", need: `≥ ${s.minProfitFactor.toFixed(2)}`, have: n ? (pf === Infinity ? "∞" : pf.toFixed(2)) : "–", ok: n > 0 && pf >= s.minProfitFactor },
    { key: "minWinningWeeks", label: "Winning weeks", need: `≥ ${pct(s.minWinningWeeks)}`, have: weekly.length ? pct(winningWeeks) : "–", ok: weekly.length > 0 && winningWeeks >= s.minWinningWeeks },
    { key: "maxDrawdownR", label: "Worst drawdown", need: `≤ ${s.maxDrawdownR}R`, have: n ? `${dd.toFixed(1)}R` : "–", ok: n > 0 && dd <= s.maxDrawdownR },
    { key: "recentTrades", label: `Last ${s.recentTrades} trades`, need: "not losing", have: recent.length ? r(recentR) : "–", ok: recent.length >= Math.min(s.recentTrades, s.minTrades) && recentR >= 0 },
    { key: "maxBestWeekShare", label: "Best week's share of profit", need: `≤ ${pct(s.maxBestWeekShare)}`, have: total > 0 ? pct(bestShare) : "–", ok: total > 0 && bestShare <= s.maxBestWeekShare },
    { key: "minFillRate", label: "Entries filled", need: `≥ ${pct(s.minFillRate)}`, have: entries.attempted ? `${pct(fill)} of ${entries.attempted}` : "–", ok: entries.attempted > 0 && fill >= s.minFillRate },
  ];
  const failed = checks.filter((c) => !c.ok);
  const ready = failed.length === 0;
  const name = horizon === "0dte" ? "0DTE" : horizon === "day" ? "Day trades" : "Swings";
  return {
    horizon,
    ready,
    checks,
    progress: checks.length ? (checks.length - failed.length) / checks.length : 0,
    summary: ready
      ? `${name}: live unlocked (${n} paper trades, ${r(expR)} per trade, ${pct(winningWeeks)} winning weeks).`
      : `${name}: live locked. Still needed: ${failed.map((c) => `${c.label.toLowerCase()} ${c.need} (now ${c.have})`).join("; ")}.`,
  };
}

/** The horizon a live contract belongs to, from its days to expiry. */
export function horizonForDte(dte: number, zeroDte = false): Horizon {
  if (zeroDte || dte <= 0) return "0dte";
  return dte <= 7 ? "day" : "swing";
}
