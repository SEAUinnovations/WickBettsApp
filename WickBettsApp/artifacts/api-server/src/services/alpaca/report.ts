// Performance report for the options lab's paper record, in the spirit of quantstats ("turn any
// strategy into an honest report that shows where it bleeds"), with the edge guide's questions
// on top: could it be luck (page 6), what does the record say to stake (page 8), and how long a
// losing streak to expect (first guide, rule 15). Pure; report.test.ts.

import { kelly, recordT, yearsToSignificance } from "./edgeMath.js";
import { streakProb } from "./optionsMath.js";

export interface ReportTrade {
  /** New York trading day the trade closed (YYYY-MM-DD). */
  day: string;
  pnlUsd: number;
  r: number;
  group?: string;
}

export interface Report {
  trades: number;
  days: number;
  startEquity: number;
  endEquity: number;
  totalUsd: number;
  returnPct: number;
  winRate: number;
  avgWinUsd: number;
  avgLossUsd: number;
  /** Average win ÷ average loss. */
  payoff: number | null;
  profitFactor: number | null;
  expectancyUsd: number;
  expectancyR: number;
  /** Annualized from daily returns (252 trading days). */
  sharpe: number | null;
  sortino: number | null;
  volatilityPct: number | null;
  maxDrawdownUsd: number;
  maxDrawdownPct: number;
  /** Trading days from the peak to the recovery (or to today if not recovered). */
  maxDrawdownDays: number;
  /** Annualized return ÷ max drawdown. */
  calmar: number | null;
  bestDay: { day: string; usd: number } | null;
  worstDay: { day: string; usd: number } | null;
  winningDaysPct: number;
  longestLosingStreak: number;
  /** Chance of a losing streak at least that long in this many trades at this win rate, if luck alone. */
  streakOdds: number | null;
  /** Guide 06: t of the mean daily R, and years of record this Sharpe needs to reach t = 2. */
  tStat: number;
  yearsToT2: number | null;
  /** Guide 08: full Kelly on the record (win rate, payoff); stake half or less. */
  kellyFull: number;
  verdict: string;
  equity: Array<{ day: string; equity: number; drawdownPct: number }>;
  byGroup: Array<{ group: string; trades: number; totalUsd: number; winRate: number; expectancyR: number; tStat: number }>;
}

const mean = (x: number[]) => (x.length ? x.reduce((a, b) => a + b, 0) / x.length : 0);
const sd = (x: number[]) => {
  if (x.length < 2) return 0;
  const m = mean(x);
  return Math.sqrt(x.reduce((a, b) => a + (b - m) ** 2, 0) / (x.length - 1));
};
const r2 = (x: number) => Math.round(x * 100) / 100;

export function performanceReport(trades: ReportTrade[], startEquity: number): Report {
  const t = [...trades].sort((a, b) => a.day.localeCompare(b.day));
  const n = t.length;
  const wins = t.filter((x) => x.pnlUsd > 0);
  const losses = t.filter((x) => x.pnlUsd < 0);
  const gross = wins.reduce((a, x) => a + x.pnlUsd, 0);
  const loss = -losses.reduce((a, x) => a + x.pnlUsd, 0);
  const total = gross - loss;
  const avgWin = wins.length ? gross / wins.length : 0;
  const avgLoss = losses.length ? loss / losses.length : 0;
  const payoff = avgLoss > 0 ? avgWin / avgLoss : null;

  // Daily equity curve.
  const byDay = new Map<string, number>();
  for (const x of t) byDay.set(x.day, (byDay.get(x.day) ?? 0) + x.pnlUsd);
  const days = [...byDay.keys()].sort();
  let eq = startEquity;
  let peak = startEquity;
  let maxDd = 0;
  let maxDdPct = 0;
  let ddStart = -1;
  let maxDdDays = 0;
  const rets: number[] = [];
  const equity: Report["equity"] = [];
  days.forEach((d, i) => {
    const before = eq;
    eq += byDay.get(d)!;
    rets.push(before > 0 ? (eq - before) / before : 0);
    if (eq >= peak) {
      if (ddStart >= 0) maxDdDays = Math.max(maxDdDays, i - ddStart);
      peak = eq;
      ddStart = -1;
    } else if (ddStart < 0) ddStart = i - 1 < 0 ? 0 : i - 1;
    const dd = peak - eq;
    const ddPct = peak > 0 ? dd / peak : 0;
    maxDd = Math.max(maxDd, dd);
    maxDdPct = Math.max(maxDdPct, ddPct);
    equity.push({ day: d, equity: r2(eq), drawdownPct: r2(ddPct * 100) });
  });
  if (ddStart >= 0) maxDdDays = Math.max(maxDdDays, days.length - 1 - ddStart);

  const vol = sd(rets);
  const down = sd(rets.filter((x) => x < 0).concat(rets.length ? [0] : []));
  const sharpe = rets.length >= 5 && vol > 0 ? (mean(rets) / vol) * Math.sqrt(252) : null;
  const sortino = rets.length >= 5 && down > 0 ? (mean(rets) / down) * Math.sqrt(252) : null;
  const annual = rets.length ? mean(rets) * 252 : 0;
  const calmar = maxDdPct > 0 && rets.length >= 5 ? annual / maxDdPct : null;

  let streak = 0;
  let longest = 0;
  for (const x of t) {
    streak = x.pnlUsd < 0 ? streak + 1 : 0;
    longest = Math.max(longest, streak);
  }
  const winRate = n ? wins.length / n : 0;
  const streakOdds = n && longest > 0 && winRate < 1 ? streakProb(longest, n, 1 - winRate) : null;
  const rt = recordT(t.map((x) => ({ date: x.day, r: x.r })));
  const dayVals = days.map((d) => ({ day: d, usd: byDay.get(d)! }));
  const kellyFull = payoff !== null ? kelly(winRate, payoff) : 0;

  const groups = new Map<string, ReportTrade[]>();
  for (const x of t) if (x.group) (groups.get(x.group) ?? groups.set(x.group, []).get(x.group)!).push(x);
  const byGroup = [...groups.entries()]
    .map(([group, g]) => ({ group, trades: g.length, totalUsd: r2(g.reduce((a, x) => a + x.pnlUsd, 0)), winRate: r2(g.filter((x) => x.pnlUsd > 0).length / g.length), expectancyR: r2(mean(g.map((x) => x.r))), tStat: r2(recordT(g.map((x) => ({ date: x.day, r: x.r }))).t) }))
    .sort((a, b) => b.totalUsd - a.totalUsd);

  const verdict =
    n === 0 ? "No closed paper trades yet."
    : n < 10 ? `${n} closed trades: far too few to tell skill from luck.`
    : rt.t >= 2 ? `t = ${rt.t.toFixed(2)} over ${rt.days} days: unlikely to be luck alone, but count how many lanes were tried (guide 6).`
    : total > 0 ? `Profitable, but t = ${rt.t.toFixed(2)} over ${rt.days} days: still could be luck. Size as if the edge might be zero.`
    : `Losing: ${total.toFixed(0)} USD over ${n} trades. The base rate (buyers overpay) is winning so far.`;

  return {
    trades: n,
    days: days.length,
    startEquity,
    endEquity: r2(eq),
    totalUsd: r2(total),
    returnPct: startEquity > 0 ? r2((total / startEquity) * 100) : 0,
    winRate: r2(winRate),
    avgWinUsd: r2(avgWin),
    avgLossUsd: r2(avgLoss),
    payoff: payoff === null ? null : r2(payoff),
    profitFactor: loss > 0 ? r2(gross / loss) : gross > 0 ? null : 0,
    expectancyUsd: n ? r2(total / n) : 0,
    expectancyR: r2(mean(t.map((x) => x.r))),
    sharpe: sharpe === null ? null : r2(sharpe),
    sortino: sortino === null ? null : r2(sortino),
    volatilityPct: rets.length >= 2 ? r2(vol * Math.sqrt(252) * 100) : null,
    maxDrawdownUsd: r2(maxDd),
    maxDrawdownPct: r2(maxDdPct * 100),
    maxDrawdownDays: maxDdDays,
    calmar: calmar === null ? null : r2(calmar),
    bestDay: dayVals.length ? dayVals.reduce((a, b) => (b.usd > a.usd ? b : a)) : null,
    worstDay: dayVals.length ? dayVals.reduce((a, b) => (b.usd < a.usd ? b : a)) : null,
    winningDaysPct: days.length ? r2((dayVals.filter((d) => d.usd > 0).length / days.length) * 100) : 0,
    longestLosingStreak: longest,
    streakOdds: streakOdds === null ? null : r2(streakOdds),
    tStat: r2(rt.t),
    yearsToT2: sharpe !== null && sharpe > 0 ? r2(yearsToSignificance(sharpe)) : null,
    kellyFull: r2(kellyFull),
    verdict,
    equity,
    byGroup,
  };
}
