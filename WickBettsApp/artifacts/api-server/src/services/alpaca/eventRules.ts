// Event and volatility checks before a buy (first options guide, rules 7 and 18; second guide
// page 4: a right call on direction can still lose on volatility). Pure; eventRules.test.ts.
//
//   Earnings      IV rises into the report and is crushed after it. A day trade or swing held
//                 across one is mostly a vega bet, not the signal's bet: skipped.
//   Ex-dividend   the stock opens lower by the dividend on the ex-date; a call held across a
//                 large one gives that up: skipped at ≥ 0.5% of the price.
//   IV rank       where today's IV sits in its own year: buyers skip the top fifth of the range,
//                 once there are enough days of history to judge.

import { ivPercentile, ivRank } from "./optionsMath.js";

export type Horizon = "0dte" | "day" | "swing";

/** Earnings inside [day, lastDay] (YYYY-MM-DD) on a trade held past today's close. */
export function earningsBlock(horizon: Horizon, day: string, lastDay: string, earnings: string | null): string | null {
  if (!earnings || horizon === "0dte") return null;
  if (earnings < day || earnings > lastDay) return null;
  return `earnings ${earnings} fall inside the hold (to ${lastDay}): implied volatility is crushed after the report`;
}

/** Ex-dividend dates after today and within the hold, on a call, at ≥ 0.5% of the price. */
export const DIVIDEND_BLOCK_PCT = 0.5;
export function dividendBlock(side: "call" | "put", day: string, lastDay: string, spot: number, dividends: Array<{ exDate: string; amount: number }>): string | null {
  if (side !== "call" || !(spot > 0)) return null;
  const d = dividends.find((x) => x.exDate > day && x.exDate <= lastDay && (x.amount / spot) * 100 >= DIVIDEND_BLOCK_PCT);
  return d ? `goes ex-dividend ${d.exDate} ($${d.amount.toFixed(2)}, ${((d.amount / spot) * 100).toFixed(1)}% of the price): the call gives that drop up` : null;
}

/** Days of IV history before IV rank may block a buy. */
export const IV_MIN_DAYS = 60;
/** Buyers skip at or above this IV rank (0–1). */
export const IV_RANK_MAX = 0.8;

export interface IvStats {
  days: number;
  ivNow: number;
  low: number | null;
  high: number | null;
  rank: number | null;
  percentile: number | null;
}

/** IV rank and percentile of today's IV against the last year (252 sessions) of daily readings. */
export function ivStats(history: Array<{ day: string; iv: number }>, ivNow: number): IvStats {
  const year = [...history].filter((h) => h.iv > 0).sort((a, b) => a.day.localeCompare(b.day)).slice(-252).map((h) => h.iv);
  if (!year.length) return { days: 0, ivNow, low: null, high: null, rank: null, percentile: null };
  const low = Math.min(...year, ivNow);
  const high = Math.max(...year, ivNow);
  return { days: year.length, ivNow, low, high, rank: ivRank(ivNow, low, high), percentile: ivPercentile(ivNow, year) };
}

export function ivBlock(s: IvStats | null): string | null {
  if (!s || s.days < IV_MIN_DAYS || s.rank === null || s.rank < IV_RANK_MAX) return null;
  return `IV rank ${Math.round(s.rank * 100)}% (IV ${(s.ivNow * 100).toFixed(0)}%, year ${((s.low ?? 0) * 100).toFixed(0)}–${((s.high ?? 0) * 100).toFixed(0)}%): buyers pay the most at the top of the range`;
}

/** ATM implied volatility from one expiry's chain: the call and put nearest the money, averaged. */
export function atmIv(chain: Array<{ strike: number; type: "call" | "put"; iv: number | null }>, spot: number): number | null {
  const pick = (t: "call" | "put") =>
    chain.filter((c) => c.type === t && typeof c.iv === "number" && c.iv > 0 && c.iv < 5).sort((a, b) => Math.abs(a.strike - spot) - Math.abs(b.strike - spot))[0]?.iv ?? null;
  const ivs = [pick("call"), pick("put")].filter((v): v is number => v !== null);
  return ivs.length ? ivs.reduce((a, b) => a + b, 0) / ivs.length : null;
}
