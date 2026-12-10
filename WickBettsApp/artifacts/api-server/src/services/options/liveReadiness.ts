// Live-unlock standards for the options bot (a week's record at most). Real-money options orders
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
  /** Trading days with at least one closed trade (a week's record at most is needed). */
  minDays: number;
  /** Average result per trade, in R (risk = entry × stop %), after costs. */
  minExpectancyR: number;
  /** Gross wins / gross losses. */
  minProfitFactor: number;
  /** Share of trading days that made money. */
  minWinningDays: number;
  /** Worst peak-to-trough run, in R. */
  maxDrawdownR: number;
  /** The most recent trades on their own must not be losing. */
  recentTrades: number;
  /** Best single day as a share of total profit (not one lucky day). */
  maxBestDayShare: number;
  /** Paper entries that actually filled at the limit. */
  minFillRate: number;
}

// The record needed is at most 7 calendar days (5 trading days). Every proven
// lane of a horizon counts together, so the trade counts are reachable in a week.
export const RECORD_DAYS_MAX = 7;
export const STANDARDS: Record<Horizon, Standards> = {
  "0dte": { minTrades: 20, minDays: 5, minExpectancyR: 0.1, minProfitFactor: 1.25, minWinningDays: 0.6, maxDrawdownR: 8, recentTrades: 10, maxBestDayShare: 0.4, minFillRate: 0.8 },
  day: { minTrades: 15, minDays: 5, minExpectancyR: 0.1, minProfitFactor: 1.3, minWinningDays: 0.6, maxDrawdownR: 8, recentTrades: 8, maxBestDayShare: 0.4, minFillRate: 0.8 },
  // Swings close over days: fewer trades, a higher bar per trade.
  swing: { minTrades: 8, minDays: 5, minExpectancyR: 0.15, minProfitFactor: 1.4, minWinningDays: 0.55, maxDrawdownR: 6, recentTrades: 5, maxBestDayShare: 0.5, minFillRate: 0.8 },
};

export interface Check {
  key: keyof Standards | "provenLanes";
  label: string;
  need: string;
  have: string;
  ok: boolean;
  /** 0–1: how close (for the progress bubbles). */
  progress: number;
}

export interface Readiness {
  horizon: Horizon;
  ready: boolean;
  checks: Check[];
  /** One line: what's left, or that it's unlocked. */
  summary: string;
  /** 0–1: share of checks passed. */
  progress: number;
  /** Lanes counted in this record: trading on paper, and proven (only proven lanes trade live). */
  lanes?: { paper: number; proven: number };
}


const pct = (x: number) => `${Math.round(x * 100)}%`;
const r = (x: number) => `${x >= 0 ? "+" : ""}${x.toFixed(2)}R`;

/**
 * trades: closed paper trades in date order (pnl after costs, r = pnl / risk).
 * entries: paper entries sent (attempted) and how many filled.
 */
export function assessReadiness(
  horizon: Horizon,
  trades: Array<{ date: string; pnlUsd: number; r: number }>,
  entries: { attempted: number; filled: number },
  standards: Standards = STANDARDS[horizon],
  lanes?: { paper: number; proven: number },
): Readiness {
  const s = standards;
  const t = [...trades].sort((a, b) => a.date.localeCompare(b.date));
  const n = t.length;
  const expR = n ? t.reduce((a, x) => a + x.r, 0) / n : 0;
  const gross = t.filter((x) => x.pnlUsd > 0).reduce((a, x) => a + x.pnlUsd, 0);
  const loss = -t.filter((x) => x.pnlUsd < 0).reduce((a, x) => a + x.pnlUsd, 0);
  const pf = loss > 0 ? gross / loss : gross > 0 ? Infinity : 0;
  const byDay = new Map<string, number>();
  for (const x of t) byDay.set(x.date, (byDay.get(x.date) ?? 0) + x.pnlUsd);
  const daily = [...byDay.values()];
  const winningDays = daily.length ? daily.filter((w) => w > 0).length / daily.length : 0;
  const total = gross - loss;
  const bestShare = total > 0 && daily.length ? Math.max(...daily) / total : 1;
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

  const c01 = (x: number) => (Number.isFinite(x) ? Math.max(0, Math.min(1, x)) : 1);
  const checks: Array<Omit<Check, "progress"> & { progress?: number }> = [
    { key: "minTrades", label: "Paper trades", need: `≥ ${s.minTrades}`, have: String(n), ok: n >= s.minTrades },
    { key: "minDays", label: "Trading days on record", need: `≥ ${s.minDays} (one week)`, have: String(daily.length), ok: daily.length >= s.minDays },
    { key: "minExpectancyR", label: "Average per trade (after costs)", need: `≥ ${r(s.minExpectancyR)}`, have: n ? r(expR) : "–", ok: n > 0 && expR >= s.minExpectancyR },
    { key: "minProfitFactor", label: "Profit factor", need: `≥ ${s.minProfitFactor.toFixed(2)}`, have: n ? (pf === Infinity ? "∞" : pf.toFixed(2)) : "–", ok: n > 0 && pf >= s.minProfitFactor },
    { key: "minWinningDays", label: "Winning days", need: `≥ ${pct(s.minWinningDays)}`, have: daily.length ? pct(winningDays) : "–", ok: daily.length > 0 && winningDays >= s.minWinningDays },
    { key: "maxDrawdownR", label: "Worst drawdown", need: `≤ ${s.maxDrawdownR}R`, have: n ? `${dd.toFixed(1)}R` : "–", ok: n > 0 && dd <= s.maxDrawdownR },
    { key: "recentTrades", label: `Last ${s.recentTrades} trades`, need: "not losing", have: recent.length ? r(recentR) : "–", ok: recent.length >= Math.min(s.recentTrades, s.minTrades) && recentR >= 0 },
    { key: "maxBestDayShare", label: "Best day's share of profit", need: `≤ ${pct(s.maxBestDayShare)}`, have: total > 0 ? pct(bestShare) : "–", ok: total > 0 && bestShare <= s.maxBestDayShare },
    { key: "minFillRate", label: "Entries filled", need: `≥ ${pct(s.minFillRate)}`, have: entries.attempted ? `${pct(fill)} of ${entries.attempted}` : "–", ok: entries.attempted > 0 && fill >= s.minFillRate },
    // The record counts every lane trading on paper; live trades only lanes that have proven themselves.
    ...(lanes ? [{ key: "provenLanes" as const, label: "Proven lanes", need: "≥ 1", have: String(lanes.proven), ok: lanes.proven >= 1, progress: lanes.proven >= 1 ? 1 : lanes.paper > 0 ? 0.5 : 0 }] : []),
  ];
  const prog: Partial<Record<keyof Standards | "provenLanes", number>> = {
    minTrades: n / s.minTrades,
    minDays: daily.length / s.minDays,
    minExpectancyR: expR / s.minExpectancyR,
    minProfitFactor: (pf === Infinity ? s.minProfitFactor : pf) / s.minProfitFactor,
    minWinningDays: winningDays / s.minWinningDays,
    maxDrawdownR: n ? (dd <= s.maxDrawdownR ? 1 : s.maxDrawdownR / dd) : 0,
    recentTrades: recent.length ? (recentR >= 0 ? recent.length / Math.min(s.recentTrades, s.minTrades) : 0) : 0,
    maxBestDayShare: total > 0 ? (bestShare <= s.maxBestDayShare ? 1 : s.maxBestDayShare / bestShare) : 0,
    minFillRate: entries.attempted ? fill / s.minFillRate : 0,
  };
  const full: Check[] = checks.map((c) => ({ ...c, progress: c.ok ? 1 : Math.min(0.99, c01(c.progress ?? prog[c.key] ?? 0)) }));
  const failed = full.filter((c) => !c.ok);
  const ready = failed.length === 0;
  const name = horizon === "0dte" ? "0DTE" : horizon === "day" ? "Day trades" : "Swings";
  return {
    horizon,
    ready,
    checks: full,
    progress: checks.length ? (checks.length - failed.length) / checks.length : 0,
    summary: ready
      ? `${name}: live unlocked (${n} paper trades, ${r(expR)} per trade, ${pct(winningDays)} winning days).`
      : `${name}: live locked. Still needed: ${failed.map((c) => `${c.label.toLowerCase()} ${c.need} (now ${c.have})`).join("; ")}.`,
    ...(lanes ? { lanes } : {}),
  };
}

/** The horizon a live contract belongs to, from its days to expiry. */
export function horizonForDte(dte: number, zeroDte = false): Horizon {
  if (zeroDte || dte <= 0) return "0dte";
  return dte <= 7 ? "day" : "swing";
}
