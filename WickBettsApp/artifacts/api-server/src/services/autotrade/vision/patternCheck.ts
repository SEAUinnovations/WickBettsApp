// Pure half of the vision agent (visionAgent.ts): checks what the model reports
// against the candles, scores the market's bias, decides what gets drawn, and
// parses the model's answer. No database, no network, so it's testable.

import { detectThesis, MTF_DEFAULTS } from "../patterns.js";
import { edgeScore } from "../setupScore.js";
import { atr, type Bar, type Side } from "../strategy.js";
import type { Overlay, Pt } from "./chartImage.js";
import { PATTERN_BOOK, PATTERN_KEYS, patternGuide, type PatternKey } from "./patternBook.js";
import { TF_MS, type PatternProb, type Tf } from "./patternStats.js";

export const VISION = {
  /** Bars shown per picture. */
  windowBars: 120,
  maxPatternsPerTf: 3,
  /** A model point may sit this many ATR outside its candle and still count. */
  pointTolAtr: 0.5,
  /** Share of a pattern's points that must sit on their candles. */
  minPointsOnCandles: 0.75,
  /** A breakout must have closed beyond the line within this many bars to be fresh. */
  freshBreakoutBars: 10,
  /** Setup edge (setupScore.ts) that counts as agreement. */
  edgeAgree: 0.15,
  minProbability: 0.5,
  /** Reward left to the target from the current price, per unit of risk to the stop (a late entry isn't an idea). */
  minRewardRisk: 1.5,
  /** Hourly history fetched per market (rolled up into 4H and daily). */
  historyDays: 200,
  keepDays: 14,
  checkEveryMs: 10 * 60_000,
  /** Wait after a 4H close before reading (data providers publish the candle). */
  graceMs: 6 * 60_000,
} as const;

const ROLE_COLOR: Record<string, string> = { neckline: "#FACC15", support: "#22C55E", resistance: "#EF4444", trendline: "#38BDF8", channel: "#A78BFA" };

export interface RawPattern {
  tf: Tf;
  kind: string;
  side: "long" | "short";
  points: Array<{ i: number; price: number; label?: string }>;
  lines: Array<{ from: Pt; to: Pt; role: string }>;
  breakout: number;
  invalidation: number;
  target: number;
  confidence: number;
  why: string;
}

export interface Check {
  label: string;
  ok: boolean;
}

export interface CheckedPattern {
  id: string;
  symbol: string;
  tf: Tf;
  kind: PatternKey;
  name: string;
  side: Side;
  status: "confirmed" | "watch" | "rejected";
  /** Anchors with their bar's open time, so a later 4H re-check can find them in a newer window. */
  points: Array<RawPattern["points"][number] & { t?: number }>;
  lines: Array<{ from: Pt & { t?: number }; to: Pt & { t?: number }; role: string }>;
  breakout: number;
  entry: number;
  stop: number;
  target: number;
  rr: number;
  /** Open time of the bar that closed beyond the line (confirmed only). */
  breakoutAt: number | null;
  prob: PatternProb;
  edge: number | null;
  checks: Check[];
  modelConfidence: number;
  why: string;
}

export interface VisionBias {
  side: Side | null;
  /** −1..+1: + long, − short, from confirmed (full) and watched (×0.3) patterns, daily weighted 0.6, 4H 0.4. */
  score: number;
  /** Probability of the strongest agreeing confirmed pattern. */
  p: number | null;
  /** e.g. "1D Inverse Head & Shoulders confirmed". */
  labels: string[];
}

// ── Checks (pure) ────────────────────────────────────────────────────────────

const sideOf = (s: string): Side => (s === "short" ? "sell" : "buy");

/**
 * Checks one pattern the model reported against the bars it was shown.
 * win: the bars in the picture (indices are into it); all: the longer history
 * for the detector; other: patterns already read on the other timeframe.
 */
export function checkPattern(
  raw: RawPattern,
  symbol: string,
  win: Bar[],
  all: Bar[],
  probOf: (kind: PatternKey, tf: Tf) => PatternProb,
  other: Array<{ side: Side; status: CheckedPattern["status"] }>,
): CheckedPattern | null {
  if (!(PATTERN_KEYS as string[]).includes(raw.kind)) return null;
  const kind = raw.kind as PatternKey;
  const doc = PATTERN_BOOK[kind];
  const side = sideOf(raw.side);
  const n = win.length;
  const a = atr(win, 14).at(-1) ?? 0;
  const checks: Check[] = [];
  const add = (label: string, ok: boolean) => {
    checks.push({ label, ok });
    return ok;
  };
  const dir = side === "buy" ? 1 : -1;

  const sideOk = add(`side fits a ${doc.bias} pattern`, doc.bias === "bilateral" || (doc.bias === "bullish") === (side === "buy"));
  const pts = (raw.points ?? []).filter((p) => Number.isInteger(p.i) && p.i >= 0 && p.i < n && Number.isFinite(p.price));
  const onCandle = pts.filter((p) => p.price >= win[p.i]!.l - VISION.pointTolAtr * a && p.price <= win[p.i]!.h + VISION.pointTolAtr * a);
  const enoughPoints = add(`${doc.minPoints}+ anchor points (${pts.length})`, pts.length >= doc.minPoints);
  const pointsReal = add(`points sit on the candles (${onCandle.length}/${pts.length})`, pts.length > 0 && onCandle.length / pts.length >= VISION.minPointsOnCandles);
  const lines = (raw.lines ?? []).filter((l) => [l.from, l.to].every((p) => p && Number.isInteger(p.i) && p.i >= 0 && p.i < n && Number.isFinite(p.price)));
  const levelsOk = add("invalidation, breakout and target in order", dir * (raw.breakout - raw.invalidation) > 0 && dir * (raw.target - raw.breakout) > 0);
  const valid = sideOk && enoughPoints && pointsReal && levelsOk;

  // Breakout: computed from the closes, never taken from the model.
  const last = win[n - 1]!;
  let breakoutAt: number | null = null;
  if (valid && dir * (last.c - raw.breakout) > 0) {
    for (let k = n - 1; k >= Math.max(1, n - VISION.freshBreakoutBars); k--) {
      if (dir * (win[k]!.c - raw.breakout) > 0 && dir * (win[k - 1]!.c - raw.breakout) <= 0) {
        breakoutAt = win[k]!.t;
        break;
      }
    }
  }
  const notDone = dir * (raw.target - last.c) > 0 && dir * (last.c - raw.invalidation) > 0;
  const broke = add(`a close beyond ${raw.breakout} in the last ${VISION.freshBreakoutBars} bars`, breakoutAt !== null && notDone);

  const th = detectThesis(all.slice(-300), TF_MS[raw.tf], MTF_DEFAULTS);
  const detector = add("the bot's own pattern detector agrees", !!th && th.side === side && (doc.detector === null || th.kind === doc.detector));
  const edgeRead = win.length >= 60 ? edgeScore(win, side) : null;
  const edgeOk = add(`price action + order flow + volume back it (edge ≥ ${VISION.edgeAgree})`, !!edgeRead && edgeRead.e >= VISION.edgeAgree);
  const htfOk = add("the other timeframe doesn't disagree", !other.some((o) => o.side !== side && o.status !== "rejected"));
  const prob = probOf(kind, raw.tf);
  const probOk = add(`measured probability ≥ ${Math.round(VISION.minProbability * 100)}% (${Math.round(prob.p * 100)}%)`, prob.p >= VISION.minProbability);

  const left = dir * (raw.target - last.c);
  const risk = dir * (last.c - raw.invalidation);
  const rrLeft = risk > 0 ? left / risk : 0;
  const rrOk = add(`at least 1:${VISION.minRewardRisk} left from here (1:${rrLeft.toFixed(1)})`, rrLeft >= VISION.minRewardRisk);
  const confirmed = valid && broke && (detector || edgeOk) && htfOk && probOk && rrOk;
  const entry = confirmed ? last.c : raw.breakout;
  return {
    id: `${symbol}|${raw.tf}|${kind}|${breakoutAt ?? Math.round(raw.breakout * 1e6)}`,
    symbol,
    tf: raw.tf,
    kind,
    name: doc.name,
    side,
    status: confirmed ? "confirmed" : valid ? "watch" : "rejected",
    points: pts.map((p) => ({ ...p, t: win[p.i]!.t })),
    lines: lines.map((l) => ({ ...l, from: { ...l.from, t: win[l.from.i]!.t }, to: { ...l.to, t: win[l.to.i]!.t } })),
    breakout: raw.breakout,
    entry,
    stop: raw.invalidation,
    target: raw.target,
    rr: Math.abs(raw.target - entry) / Math.max(1e-12, Math.abs(entry - raw.invalidation)),
    breakoutAt: confirmed ? breakoutAt : null,
    prob,
    edge: edgeRead?.e ?? null,
    checks,
    modelConfidence: Math.max(0, Math.min(1, Number(raw.confidence) || 0)),
    why: String(raw.why ?? "").slice(0, 400),
  };
}

/** The market's bias from its checked patterns: daily 0.6, 4H 0.4; watched patterns count ×0.3. */
export function biasOf(patterns: CheckedPattern[]): VisionBias {
  let score = 0;
  for (const p of patterns) {
    if (p.status === "rejected") continue;
    const w = (p.tf === "1D" ? 0.6 : 0.4) * (p.status === "confirmed" ? 1 : 0.3);
    score += (p.side === "buy" ? 1 : -1) * w * Math.max(0, 2 * p.prob.p - 1) * 2;
  }
  score = Math.max(-1, Math.min(1, score));
  const side: Side | null = Math.abs(score) < 0.05 ? null : score > 0 ? "buy" : "sell";
  const agreeing = patterns.filter((p) => p.status === "confirmed" && p.side === side).sort((x, y) => y.prob.p - x.prob.p);
  return { side, score, p: agreeing[0]?.prob.p ?? null, labels: patterns.filter((p) => p.status !== "rejected").map((p) => `${p.tf} ${p.name} ${p.status}`) };
}

/** What to draw for a checked pattern. */
export function overlaysFor(p: CheckedPattern): Overlay[] {
  const col = p.status === "confirmed" ? (p.side === "buy" ? "#22C55E" : "#EF4444") : "#94A3B8";
  const out: Overlay[] = [];
  for (const l of p.lines) out.push({ kind: "line", a: l.from, b: l.to, color: ROLE_COLOR[l.role] ?? "#38BDF8", label: l.role, extend: l.role === "neckline" });
  for (const pt of p.points) out.push({ kind: "point", at: { i: pt.i, price: pt.price }, color: col, label: pt.label });
  if (p.status !== "rejected") {
    out.push({ kind: "level", price: p.target, color: "#22C55E", label: `TP ${fmt(p.target)}` });
    out.push({ kind: "level", price: p.stop, color: "#EF4444", label: `SL ${fmt(p.stop)}`, dash: true });
    out.push({ kind: "level", price: p.entry, color: "#E2E8F0", label: `${p.status === "confirmed" ? "IN" : "BRK"} ${fmt(p.entry)}`, dash: p.status !== "confirmed" });
  }
  return out;
}

export const fmt = (x: number) => (Math.abs(x) >= 1000 ? x.toFixed(1) : Math.abs(x) >= 10 ? x.toFixed(2) : x.toPrecision(5));

// ── The model ────────────────────────────────────────────────────────────────

export const SYSTEM = `You are a chart-pattern analyst. You get two candlestick charts of one market: first the DAILY, then the 4H. Each chart's bars are numbered along the bottom (0 = oldest shown, every 10th labelled; the last bar is labelled too) and prices run up the right edge.

Report only classical patterns you can clearly see, from this list (use the key exactly):
${patternGuide()}

For each pattern give its anchor points as bar numbers and prices read off the chart (peaks, troughs, touches: at least the number the pattern needs), the lines that draw it (neckline / support / resistance / trendline / channel) as two points each, the breakout level, the invalidation level and the measured-move target. Read prices carefully from the right-hand axis. Patterns still forming are fine; say so in "why". At most ${VISION.maxPatternsPerTf} per chart. Report nothing rather than guess.

Answer with JSON only:
{"patterns":[{"tf":"1D"|"4H","kind":"<key>","side":"long"|"short","points":[{"i":<bar>,"price":<price>,"label":"<e.g. left shoulder>"}],"lines":[{"from":{"i":<bar>,"price":<price>},"to":{"i":<bar>,"price":<price>},"role":"neckline"|"support"|"resistance"|"trendline"|"channel"}],"breakout":<price>,"invalidation":<price>,"target":<price>,"confidence":<0-1>,"why":"<one sentence>"}]}`;

export function parseModel(x: unknown): RawPattern[] {
  const arr = (x as { patterns?: unknown } | null)?.patterns;
  if (!Array.isArray(arr)) return [];
  return arr
    .filter((p): p is RawPattern => !!p && typeof p === "object" && (p.tf === "1D" || p.tf === "4H") && typeof p.kind === "string" && (p.side === "long" || p.side === "short"))
    .map((p) => ({ ...p, breakout: Number(p.breakout), invalidation: Number(p.invalidation), target: Number(p.target), points: Array.isArray(p.points) ? p.points.map((q) => ({ i: Math.round(Number(q.i)), price: Number(q.price), label: q.label ? String(q.label).slice(0, 24) : undefined })) : [], lines: Array.isArray(p.lines) ? p.lines.map((l) => ({ from: { i: Math.round(Number(l.from?.i)), price: Number(l.from?.price) }, to: { i: Math.round(Number(l.to?.i)), price: Number(l.to?.price) }, role: String(l.role ?? "trendline") })) : [] }));
}


/**
 * A pattern read earlier, moved into a newer window of bars (anchors found by
 * bar time) so the 4H re-check can test it again without asking the model.
 * Null when its anchors have scrolled out of the picture.
 */
export function remapToWindow(c: CheckedPattern, win: Bar[]): RawPattern | null {
  const idx = new Map(win.map((b, i) => [b.t, i]));
  const at = (p: { i: number; t?: number }) => (p.t !== undefined ? idx.get(p.t) : undefined);
  const points = c.points.flatMap((p) => {
    const i = at(p);
    return i === undefined ? [] : [{ i, price: p.price, label: p.label }];
  });
  if (points.length < c.points.length) return null;
  const lines = c.lines.flatMap((l) => {
    const a = at(l.from);
    const b = at(l.to);
    return a === undefined || b === undefined ? [] : [{ from: { i: a, price: l.from.price }, to: { i: b, price: l.to.price }, role: l.role }];
  });
  return { tf: c.tf, kind: c.kind, side: c.side === "buy" ? "long" : "short", points, lines, breakout: c.breakout, invalidation: c.stop, target: c.target, confidence: c.modelConfidence, why: c.why };
}
