// The prop bot's math. Pure and deterministic (seeded), shared by the
// runner, the lane grader and the app.
//
//  1. Correlated risk. Two open trades on correlated markets are close to one
//     bigger trade. Portfolio risk (what the account loses if every stop is
//     hit together, weighted by how often they move together):
//        R_p = sqrt( Σ_i Σ_j ρ_ij · r_i · r_j )
//     With ES and NQ (ρ ≈ 0.9), two $200 risks are ≈ $390 of risk, not $283.
//     The runner never lets R_p (plus the new trade) exceed what is left of
//     the day's loss budget. Worst case, every stop hits at once (the sum),
//     is also kept under the room to the Max Loss Limit.
//
//  2. Consistency cap. With a consistency rule c (largest day ÷ total profit)
//     and a goal G, a day may make at most
//        cap = max( c·G , c·P / (1 − c) )
//     where P is the profit already banked this cycle: c·G keeps the largest
//     day under c once the goal is reached; c·P/(1−c) is the most today can
//     add without breaking the ratio right now. The bot stops new trades at
//     85% of the cap (open trades can still run).
//
//  3. Pass odds. Monte Carlo of the account's own rules: each day draws a
//     number of trades (Poisson, the lane's frequency), each trade's result is
//     a resample of the lane's replayed R multiples × the $ risk. The day stops
//     at the loss budget or the profit cap, the Max Loss Limit trails at each
//     close (or intraday) and locks like Lucid's does. A path passes when it
//     reaches the goal with the largest day within the consistency limit and
//     enough days; it busts when equity touches the MLL. The risk per trade
//     with the best pass odds (bust odds no more than BUST_CEILING) is the one
//     the bot uses.
//
//  4. Shared evidence. A playbook graded on the futures and on the GenesisFX
//     CFD of the same market is the same edge measured twice: expectancies
//     are averaged by their effective sample sizes before staging.

import type { PropRuleSet } from "./lucid.js";

// ── 1. Correlation ──────────────────────────────────────────────────────────

/** Markets that move together, for hedging and exposure checks. */
export const CORR_GROUP: Record<string, string> = {
  nasdaq: "equities", sp500: "equities", dow: "equities", russell: "equities",
  gold: "metals", silver: "metals",
  crude: "energy", natgas: "energy",
};

/** Daily-return correlations used for exposure (conservative, rounded up). */
const RHO: Record<string, number> = {
  "nasdaq|sp500": 0.92, "dow|sp500": 0.9, "dow|nasdaq": 0.8, "russell|sp500": 0.85, "nasdaq|russell": 0.8, "dow|russell": 0.85,
  "gold|silver": 0.8,
  "crude|natgas": 0.3,
};

export function rho(a: string, b: string): number {
  if (a === b) return 1;
  const k = [a, b].sort().join("|");
  if (RHO[k] !== undefined) return RHO[k]!;
  // Different groups: small positive link (risk-on/risk-off days).
  return CORR_GROUP[a] && CORR_GROUP[a] === CORR_GROUP[b] ? 0.7 : 0.1;
}

export interface ExposureLeg {
  market: string;
  /** +1 long, −1 short. */
  dir: 1 | -1;
  /** $ lost if the stop is hit. */
  riskUsd: number;
}

/** Portfolio risk R_p = sqrt(Σ ρ_ij s_i s_j r_i r_j), with s = direction. */
export function portfolioRisk(legs: ExposureLeg[]): number {
  let v = 0;
  for (const a of legs) for (const b of legs) v += rho(a.market, b.market) * a.dir * b.dir * a.riskUsd * b.riskUsd;
  return Math.sqrt(Math.max(0, v));
}

// ── 2. Consistency ──────────────────────────────────────────────────────────

/** Most profit one day may add (see header). Null when the rule set has no consistency rule. */
export function consistencyCap(c: number | null, goal: number, bankedProfit: number): number | null {
  if (c === null || !(c > 0) || c >= 1) return null;
  return Math.max(c * goal, (c * Math.max(0, bankedProfit)) / (1 - c));
}

/** Largest day ÷ total profit (null while total ≤ 0). */
export function consistencyPct(dayPnls: number[]): number | null {
  const total = dayPnls.reduce((a, b) => a + b, 0);
  if (!(total > 0)) return null;
  return Math.max(0, ...dayPnls) / total;
}

/** Days a goal needs at minimum under consistency c: ceil(1/c). */
export function minDaysFor(c: number | null): number {
  return c && c > 0 ? Math.ceil(1 / c - 1e-9) : 1;
}

// ── 3. Pass odds ────────────────────────────────────────────────────────────

/** Seeded PRNG (mulberry32): same inputs → same odds. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function poisson(lambda: number, u: () => number): number {
  const l = Math.exp(-lambda);
  let k = 0;
  let p = 1;
  do {
    k++;
    p *= u();
  } while (p > l && k < 50);
  return k - 1;
}

export interface OddsInput {
  /** Replayed R multiples of the lane (after costs, prop hold rule applied). */
  rs: number[];
  /** Average trades per trading day the lane produces. */
  tradesPerDay: number;
  /** $ risked per trade. */
  riskUsd: number;
  rules: PropRuleSet;
  /** Where the account is now. */
  start: { profit: number; peakEodProfit: number; days: number[]; mllLocked?: boolean };
  /** Goal in profit from the cycle start. */
  goal: number;
  /** Bot limits per day. */
  maxTradesPerDay: number;
  /** Day stops at this loss (bot budget, ≤ DLL). */
  dayLossStop: number;
  /** Day stops at this profit (consistency cap or daily target); null = none. */
  dayProfitStop: number | null;
  days?: number;
  paths?: number;
  seed?: number;
}

export interface Odds {
  pass: number;
  bust: number;
  /** Neither by the horizon. */
  open: number;
  medianDays: number | null;
  /** Average $ per day. */
  evPerDay: number;
}

/**
 * Monte Carlo of the account's rules (see header). Profits here are relative
 * to the start balance; the MLL is start − amount, trailing the peak (EOD or
 * intraday) up to the lock.
 */
export function passOdds(i: OddsInput): Odds {
  const paths = i.paths ?? 1500;
  const horizon = i.days ?? 40;
  const u = rng(i.seed ?? 7);
  const { mll } = i.rules;
  const lockProfit = mll.lockedAt - i.rules.startBalance; // +100
  const trailUntilProfit = mll.trailUntil - i.rules.startBalance;
  const c = i.rules.consistencyPct;
  const minDays = Math.max(i.rules.minDays ?? 1, i.rules.payout?.qualifyingDays ?? 1);
  const qualMin = i.rules.payout?.minDayProfit ?? null;
  let pass = 0;
  let bust = 0;
  const passDays: number[] = [];
  let evSum = 0;
  if (!i.rs.length || !(i.riskUsd > 0)) return { pass: 0, bust: 0, open: 1, medianDays: null, evPerDay: 0 };
  for (let p = 0; p < paths; p++) {
    let profit = i.start.profit;
    let peak = i.start.peakEodProfit;
    let locked = !!i.start.mllLocked || peak >= trailUntilProfit;
    const days = [...i.start.days];
    let outcome: "pass" | "bust" | null = null;
    let d = 0;
    for (; d < horizon && !outcome; d++) {
      const n = Math.min(i.maxTradesPerDay, poisson(i.tradesPerDay, u));
      let day = 0;
      let intraPeak = profit;
      const floor = () => (locked ? lockProfit : Math.min(peak - mll.amount, lockProfit));
      for (let k = 0; k < n; k++) {
        const r = i.rs[Math.floor(u() * i.rs.length)]!;
        // A losing trade can't lose more than its stop (gaps are rare on index micros); cap at −1.2R.
        const pnl = Math.max(r, -1.2) * i.riskUsd;
        // Worst point of the trade: assume the stop-side excursion first for losers.
        if (profit + day + Math.min(0, pnl) <= floor()) {
          outcome = "bust";
          break;
        }
        day += pnl;
        if (mll.type === "intraday") {
          intraPeak = Math.max(intraPeak, profit + day);
          peak = Math.max(peak, intraPeak);
          if (peak >= trailUntilProfit) locked = true;
        }
        if (day <= -i.dayLossStop) break;
        if (i.dayProfitStop !== null && day >= i.dayProfitStop) break;
      }
      if (outcome) break;
      profit += day;
      evSum += day;
      if (n > 0) days.push(day);
      if (mll.type === "eod") {
        peak = Math.max(peak, profit);
        if (peak >= trailUntilProfit) locked = true;
      }
      const total = days.reduce((a, b) => a + b, 0);
      const consOk = c === null || (total > 0 && Math.max(...days) / total <= c);
      const qualOk = qualMin === null || days.filter((x) => x >= qualMin).length >= (i.rules.payout?.qualifyingDays ?? 0);
      if (profit >= i.goal && consOk && qualOk && days.length >= minDays) {
        outcome = "pass";
        passDays.push(d + 1);
      }
    }
    if (outcome === "pass") pass++;
    else if (outcome === "bust") bust++;
  }
  passDays.sort((a, b) => a - b);
  return {
    pass: pass / paths,
    bust: bust / paths,
    open: (paths - pass - bust) / paths,
    medianDays: passDays.length ? passDays[Math.floor(passDays.length / 2)]! : null,
    evPerDay: evSum / (paths * horizon),
  };
}

/** Bust odds the bot accepts when choosing risk. */
export const BUST_CEILING = 0.2;

/**
 * Tries risk per trade from 2% to 25% of the MLL amount and keeps the one
 * with the best pass odds whose bust odds stay ≤ BUST_CEILING (ties → less risk).
 */
export function bestRisk(i: Omit<OddsInput, "riskUsd">, minRiskUsd: number): { riskUsd: number; odds: Odds } | null {
  const amount = i.rules.mll.amount;
  const grid = [0.02, 0.035, 0.05, 0.075, 0.1, 0.125, 0.15, 0.2, 0.25].map((f) => Math.round(f * amount));
  let best: { riskUsd: number; odds: Odds } | null = null;
  for (const riskUsd of grid) {
    if (riskUsd < minRiskUsd) continue;
    const odds = passOdds({ ...i, riskUsd, paths: i.paths ?? 800 });
    if (odds.bust > BUST_CEILING) continue;
    if (!best || odds.pass > best.odds.pass + 0.01) best = { riskUsd, odds };
  }
  return best;
}

// ── 4. Shared evidence ──────────────────────────────────────────────────────

export interface Evidence {
  avgR: number;
  winRate: number;
  /** Effective sample size (recency-weighted trade count). */
  weight: number;
}

/** Two measurements of the same edge, averaged by sample size. */
export function combineEvidence(a: Evidence | null, b: Evidence | null): Evidence | null {
  if (!a) return b;
  if (!b) return a;
  const w = a.weight + b.weight;
  if (!(w > 0)) return a;
  return { avgR: (a.avgR * a.weight + b.avgR * b.weight) / w, winRate: (a.winRate * a.weight + b.winRate * b.weight) / w, weight: w };
}

/** Share of total profit made by trades held ≤ holdSec (Lucid's microscalping test). */
export function microscalpShare(holds: Array<{ sec: number; pnl: number }>, holdSec = 5): number {
  const wins = holds.filter((h) => h.pnl > 0);
  const total = wins.reduce((a, h) => a + h.pnl, 0);
  if (!(total > 0)) return 0;
  return wins.filter((h) => h.sec <= holdSec).reduce((a, h) => a + h.pnl, 0) / total;
}
