// Relationship monitor: checks, from actual prices, whether each intermarket
// rule is holding right now before the coordinator leans on it. Pure.
//
// Each rule has an expected sign (e.g. dollar vs gold: −1, they move
// opposite). We measure the Pearson correlation of matched hourly returns
// over a 20-day window (regime) and a 5-day window (intraday), and turn it
// into a factor from −1 to +1:
//   +1   relationship holding as expected   → rule used at full strength
//    0   relationship broken (no link)      → rule switched off
//   −1   relationship inverted              → rule flipped (e.g. gold moving
//        WITH the dollar, as in much of 2022–2024)
// Hard vetoes only apply while the factor is ≥ 0.5.

import type { Bar } from "./strategy.js";

export type SeriesKey = "VIX" | "DOLLAR" | "RATES" | "NAS100" | "US30" | "SPX500" | "XAUUSD" | "XAGUSD" | "GBPJPY";

export interface RelationshipDef {
  id: RelId;
  label: string;
  a: SeriesKey;
  b: SeriesKey;
  /** +1 = should move together, −1 = should move opposite. */
  expected: 1 | -1;
  /** For rates, use absolute changes (yield points) instead of % returns. */
  aAbsolute?: boolean;
}

export type RelId = "vix_stocks" | "dollar_gold" | "yields_nasdaq" | "yields_gold" | "stocks_gbpjpy";

export const RELATIONSHIPS: RelationshipDef[] = [
  { id: "vix_stocks", label: "VIX up ↔ stocks down", a: "VIX", b: "SPX500", expected: -1 },
  { id: "dollar_gold", label: "Dollar up ↔ gold down", a: "DOLLAR", b: "XAUUSD", expected: -1 },
  { id: "yields_nasdaq", label: "Yields up ↔ Nasdaq down", a: "RATES", b: "NAS100", expected: -1, aAbsolute: true },
  { id: "yields_gold", label: "Yields up ↔ gold down", a: "RATES", b: "XAUUSD", expected: -1, aAbsolute: true },
  { id: "stocks_gbpjpy", label: "Stocks up ↔ GBPJPY up", a: "SPX500", b: "GBPJPY", expected: 1 },
];

export const LONG_WINDOW_H = 20 * 24;
export const SHORT_WINDOW_H = 5 * 24;
/** Fewer matched hourly returns than this and the window is treated as unknown. */
export const MIN_PAIRS = 30;

const HOUR = 3_600_000;

export function pearson(xs: number[], ys: number[]): number | null {
  const n = Math.min(xs.length, ys.length);
  if (n < 3) return null;
  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i++) {
    mx += xs[i];
    my += ys[i];
  }
  mx /= n;
  my /= n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = xs[i] - mx;
    const dy = ys[i] - my;
    sxy += dx * dy;
    sxx += dx * dx;
    syy += dy * dy;
  }
  if (sxx === 0 || syy === 0) return null;
  return sxy / Math.sqrt(sxx * syy);
}

function lowerBound(bars: Bar[], t: number): number {
  let lo = 0;
  let hi = bars.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid].t < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Hour-by-hour returns of two series over [from, to), keeping only hours where
 * BOTH series have this bar and the previous hour's bar (so a VIX bar that only
 * trades in US hours is matched against the same hours of gold).
 * Only bars that had closed by `to` are used.
 */
export function matchedReturns(
  a: Bar[],
  b: Bar[],
  from: number,
  to: number,
  aAbsolute = false,
  bAbsolute = false,
): { xs: number[]; ys: number[] } {
  const key = (t: number) => Math.floor(t / HOUR);
  const mapB = new Map<number, number>();
  for (let i = lowerBound(b, from - HOUR); i < b.length && b[i].t + HOUR <= to; i++) mapB.set(key(b[i].t), b[i].c);
  const xs: number[] = [];
  const ys: number[] = [];
  let prevA: { k: number; c: number } | null = null;
  for (let i = lowerBound(a, from - HOUR); i < a.length && a[i].t + HOUR <= to; i++) {
    const k = key(a[i].t);
    const cur = { k, c: a[i].c };
    if (prevA && prevA.k === k - 1 && a[i].t >= from) {
      const b0 = mapB.get(k - 1);
      const b1 = mapB.get(k);
      if (b0 !== undefined && b1 !== undefined && prevA.c > 0 && b0 > 0) {
        xs.push(aAbsolute ? cur.c - prevA.c : cur.c / prevA.c - 1);
        ys.push(bAbsolute ? b1 - b0 : b1 / b0 - 1);
      }
    }
    prevA = cur;
  }
  return { xs, ys };
}

export interface RelationshipReading {
  id: RelId;
  label: string;
  /** Correlation over the last 20 days / 5 days (null = not enough overlap). */
  r20d: number | null;
  r5d: number | null;
  /** −1 inverted … 0 broken … +1 holding. */
  factor: number | null;
  status: "holding" | "weak" | "broken" | "inverted" | "unknown";
}

/** Maps a correlation in the expected direction (s = r × expected) to −1…+1. */
export function factorFromAgreement(s: number): number {
  if (Math.abs(s) < 0.1) return 0;
  return Math.max(-1, Math.min(1, s / 0.3));
}

export function statusOf(factor: number | null): RelationshipReading["status"] {
  if (factor === null) return "unknown";
  if (factor >= 0.66) return "holding";
  if (factor > 0) return "weak";
  if (factor <= -0.33) return "inverted";
  return "broken";
}

export type SeriesMap = Partial<Record<SeriesKey, Bar[]>>;

/** All relationship readings as of time t. */
export function readRelationships(series: SeriesMap, t: number): RelationshipReading[] {
  return RELATIONSHIPS.map((def) => {
    const a = series[def.a];
    const b = series[def.b];
    if (!a?.length || !b?.length) return { id: def.id, label: def.label, r20d: null, r5d: null, factor: null, status: "unknown" };
    const corr = (hours: number) => {
      const { xs, ys } = matchedReturns(a, b, t - hours * HOUR, t, def.aAbsolute);
      return xs.length >= MIN_PAIRS ? pearson(xs, ys) : null;
    };
    const r20d = corr(LONG_WINDOW_H);
    const r5d = corr(SHORT_WINDOW_H);
    // 60% regime (20d), 40% intraday (5d); either alone if the other is missing.
    const parts: Array<[number, number]> = [];
    if (r20d !== null) parts.push([factorFromAgreement(r20d * def.expected), 0.6]);
    if (r5d !== null) parts.push([factorFromAgreement(r5d * def.expected), 0.4]);
    const factor = parts.length ? parts.reduce((s, [f, w]) => s + f * w, 0) / parts.reduce((s, [, w]) => s + w, 0) : null;
    return { id: def.id, label: def.label, r20d, r5d, factor, status: statusOf(factor) };
  });
}

export type RelationshipFactors = Partial<Record<RelId, number | null>>;

export function factorsOf(readings: RelationshipReading[]): RelationshipFactors {
  return Object.fromEntries(readings.map((r) => [r.id, r.factor]));
}
