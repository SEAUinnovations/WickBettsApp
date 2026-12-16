// Statistics behind every chart pattern (Dec 2026). A pattern's probability is its
// published prior (patternBook.ts, or a neutral 50%) blended with what we measured:
//
//   history  the bot's own detector (patterns.ts) replayed over each market's daily
//            and 4H history: every confirmed double top / bottom, head & shoulders
//            and cup & handle, and whether its target came before its invalidation;
//            beside it the baseline: ordinary candles with the same stop and target
//   live     every pattern the vision agent reported, tracked to target or stop
//
//   p = (wins + p₀·K) / (decided + K)        K = PRIOR_TRADES, p₀ = the prior
//   edge = p − baseline                       does it beat ordinary candles here?
//
// Pure apart from the caller's storage; patternStats.test.ts.

import { detectThesis, MTF_DEFAULTS } from "../patterns.js";
import type { Bar, Side } from "../strategy.js";
import { PATTERN_BOOK, PRIOR_TRADES, type PatternKey } from "./patternBook.js";

export type Tf = "1D" | "4H";
export const TF_MS: Record<Tf, number> = { "1D": 86_400_000, "4H": 14_400_000 };
/** A pattern still open after this many bars counts as neither won nor lost. */
export const MAX_HOLD_BARS: Record<Tf, number> = { "1D": 40, "4H": 60 };

export type Outcome = "target" | "stop" | "expired" | "open";

/** First of target / stop reached in later bars (a bar touching both counts as the stop: conservative). */
export function resolveOutcome(side: Side, stop: number, target: number, after: Bar[], maxBars: number): { outcome: Outcome; bars: number } {
  for (let k = 0; k < after.length && k < maxBars; k++) {
    const b = after[k]!;
    const hitStop = side === "buy" ? b.l <= stop : b.h >= stop;
    const hitTarget = side === "buy" ? b.h >= target : b.l <= target;
    if (hitStop) return { outcome: "stop", bars: k + 1 };
    if (hitTarget) return { outcome: "target", bars: k + 1 };
  }
  return { outcome: after.length >= maxBars ? "expired" : "open", bars: Math.min(after.length, maxBars) };
}

export interface HistEvent {
  kind: PatternKey;
  side: Side;
  /** Open time of the confirming bar. */
  at: number;
  entry: number;
  stop: number;
  target: number;
  outcome: Outcome;
  /** Ordinary candles with the same stop and target distances, same side: share reaching target first. */
  baseline: number | null;
}

/**
 * Replays the detector over a market's bars: each pattern on the bar that confirmed it,
 * entered at that bar's close, resolved on the bars after. Windows of 300 bars keep it fast.
 */
export function scanDetector(bars: Bar[], tf: Tf): HistEvent[] {
  const out: HistEvent[] = [];
  const seen = new Set<string>();
  for (let i = 60; i < bars.length; i++) {
    const win = bars.slice(Math.max(0, i - 299), i + 1);
    const th = detectThesis(win, TF_MS[tf], MTF_DEFAULTS);
    if (!th || th.confirmedAt !== bars[i]!.t) continue;
    const key = `${th.kind}|${th.confirmedAt}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const entry = bars[i]!.c;
    const side = th.side;
    if (side === "buy" ? !(th.invalidation < entry && th.target > entry) : !(th.invalidation > entry && th.target < entry)) continue;
    const r = resolveOutcome(side, th.invalidation, th.target, bars.slice(i + 1), MAX_HOLD_BARS[tf]);
    out.push({ kind: th.kind as PatternKey, side, at: th.confirmedAt, entry, stop: th.invalidation, target: th.target, outcome: r.outcome, baseline: baselineRate(bars, side, Math.abs(entry - th.invalidation), Math.abs(th.target - entry), MAX_HOLD_BARS[tf]) });
  }
  return out;
}

/** Share of ordinary bars (every 2nd, entered at the close) whose target came before the stop. */
export function baselineRate(bars: Bar[], side: Side, stopDist: number, targetDist: number, maxBars: number): number | null {
  if (!(stopDist > 0) || !(targetDist > 0)) return null;
  let wins = 0;
  let decided = 0;
  for (let i = 20; i < bars.length - 1; i += 2) {
    const e = bars[i]!.c;
    const stop = side === "buy" ? e - stopDist : e + stopDist;
    const target = side === "buy" ? e + targetDist : e - targetDist;
    const r = resolveOutcome(side, stop, target, bars.slice(i + 1, i + 1 + maxBars), maxBars);
    if (r.outcome === "target") wins++;
    if (r.outcome === "target" || r.outcome === "stop") decided++;
  }
  return decided >= 10 ? wins / decided : null;
}

export interface PatternRecord {
  /** Decided trades (target or stop), and how many hit the target. */
  n: number;
  wins: number;
  /** Mean baseline over those trades, when known. */
  baseline: number | null;
}

export interface PatternProb {
  kind: PatternKey;
  tf: Tf;
  /** Blended probability of the target before the invalidation. */
  p: number;
  prior: number;
  priorSource: string;
  history: PatternRecord;
  live: PatternRecord;
  /** p − baseline (null without a baseline): does the pattern beat ordinary candles? */
  edge: number | null;
}

export function recordOf(rows: Array<{ outcome: Outcome; baseline?: number | null }>): PatternRecord {
  const decided = rows.filter((r) => r.outcome === "target" || r.outcome === "stop");
  const bl = decided.map((r) => r.baseline).filter((x): x is number => x !== null && x !== undefined);
  return { n: decided.length, wins: decided.filter((r) => r.outcome === "target").length, baseline: bl.length ? bl.reduce((a, b) => a + b, 0) / bl.length : null };
}

/** Prior + history + live, as one probability (Beta posterior mean). */
export function patternProbability(kind: PatternKey, tf: Tf, history: PatternRecord, live: PatternRecord): PatternProb {
  const doc = PATTERN_BOOK[kind];
  const prior = doc.published?.rate ?? 0.5;
  const n = history.n + live.n;
  const wins = history.wins + live.wins;
  const p = (wins + prior * PRIOR_TRADES) / (n + PRIOR_TRADES);
  const baseline = history.baseline ?? live.baseline;
  return {
    kind,
    tf,
    p,
    prior,
    priorSource: doc.published?.source ?? "no reliable published figure: neutral 50% until measured",
    history,
    live,
    edge: baseline === null ? null : p - baseline,
  };
}
