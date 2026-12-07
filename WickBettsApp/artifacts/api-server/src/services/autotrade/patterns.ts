// Higher-timeframe thesis + lower-timeframe price-action entry.
//
// The thesis comes from a chart pattern confirmed on 30m / 1H / 4H, where
// patterns hold best:
//   bullish: double bottom, inverse head & shoulders, cup & handle
//   bearish: double top, head & shoulders, inverted cup & handle
// A pattern is confirmed by the first close through its neckline (or rim).
// It gives a direction, an invalidation level and a measured-move target,
// and stays live for a limited number of thesis bars.
//
// The entry comes from 5m price action in the thesis direction: after the
// HTF break, wait for a pullback that holds (a 5m swing low for longs, above
// the invalidation), then enter on the first 5m close that breaks the last
// 5m swing high (break of structure). Stop goes just past that 5m swing;
// target is the pattern's measured move, and the trade needs at least 2R.
//
// Pure (no DB, no network). Bearish patterns are found by mirroring the bars
// (price → −price) and running the bullish detectors.

import { atr, swingPivots, type Bar, type Side, type TradeIdea } from "./strategy.js";

export type PatternKind =
  | "double_bottom"
  | "double_top"
  | "inverse_head_shoulders"
  | "head_shoulders"
  | "cup_handle"
  | "inverse_cup_handle";

export const PATTERN_LABEL: Record<PatternKind, string> = {
  double_bottom: "Double bottom",
  double_top: "Double top",
  inverse_head_shoulders: "Inverse head & shoulders",
  head_shoulders: "Head & shoulders",
  cup_handle: "Cup & handle",
  inverse_cup_handle: "Inverted cup & handle",
};

export interface Thesis {
  kind: PatternKind;
  side: Side;
  /** Open time of the HTF bar whose close confirmed the pattern. */
  confirmedAt: number;
  /** Thesis is dropped after this time (ms). */
  expiresAt: number;
  neckline: number;
  /** Price beyond which the pattern has failed. */
  invalidation: number;
  /** Measured-move target. */
  target: number;
}

export interface MtfParams {
  /** Swing strength on the thesis timeframe. */
  htfPivot: number;
  /** Thesis lifetime in thesis bars after confirmation. */
  maxAgeBars: number;
  /** Swing strength on the entry timeframe. */
  ltfPivot: number;
  minRewardRisk: number;
}

export const MTF_DEFAULTS: MtfParams = { htfPivot: 3, maxAgeBars: 12, ltfPivot: 2, minRewardRisk: 2 };

const mirror = (bars: Bar[]): Bar[] => bars.map((b) => ({ t: b.t, o: -b.o, h: -b.l, l: -b.h, c: -b.c }));

/** Swing points with consecutive same-kind points collapsed to the extreme. */
function alternating(bars: Bar[], strength: number): Array<{ index: number; price: number; kind: "high" | "low" }> {
  const out: Array<{ index: number; price: number; kind: "high" | "low" }> = [];
  for (const p of swingPivots(bars, strength).sort((a, b) => a.index - b.index)) {
    const last = out[out.length - 1];
    if (last && last.kind === p.kind) {
      if ((p.kind === "high" && p.price > last.price) || (p.kind === "low" && p.price < last.price)) out[out.length - 1] = p;
    } else out.push(p);
  }
  return out;
}

/** First bar after `from` (exclusive) that closes above `level`, or -1. */
function firstCloseAbove(bars: Bar[], from: number, level: number): number {
  for (let i = from + 1; i < bars.length; i++) if (bars[i]!.c > level) return i;
  return -1;
}

interface Raw {
  kind: "double_bottom" | "inverse_head_shoulders" | "cup_handle";
  confirmIndex: number;
  neckline: number;
  invalidation: number;
  target: number;
}

/** Bullish patterns on (possibly mirrored) bars, confirmed within the last maxAgeBars. */
function bullish(bars: Bar[], p: MtfParams): Raw[] {
  const n = bars.length;
  if (n < 40) return [];
  const a = atr(bars, 14)[n - 1]!;
  if (!Number.isFinite(a) || a <= 0) return [];
  const piv = alternating(bars, p.htfPivot);
  const out: Raw[] = [];
  const recent = (i: number) => i >= 0 && i >= n - 1 - p.maxAgeBars;

  for (let k = piv.length - 1; k >= 2 && k >= piv.length - 8; k--) {
    // Double bottom: low, high, low.
    const [l1, h, l2] = [piv[k - 2]!, piv[k - 1]!, piv[k]!];
    if (l1.kind === "low" && h.kind === "high" && l2.kind === "low") {
      const bottom = Math.min(l1.price, l2.price);
      if (Math.abs(l1.price - l2.price) <= 0.5 * a && h.price - bottom >= 1.5 * a && l2.index - l1.index >= 5) {
        const c = firstCloseAbove(bars, l2.index, h.price);
        if (recent(c) && !bars.slice(l2.index + 1, c).some((b) => b.l < bottom)) {
          out.push({ kind: "double_bottom", confirmIndex: c, neckline: h.price, invalidation: bottom, target: h.price + (h.price - bottom) });
        }
      }
    }
    // Inverse head & shoulders: low, high, LOW (head), high, low.
    if (k >= 4) {
      const [ls, t1, hd, t2, rs] = [piv[k - 4]!, piv[k - 3]!, piv[k - 2]!, piv[k - 1]!, piv[k]!];
      if (ls.kind === "low" && t1.kind === "high" && hd.kind === "low" && t2.kind === "high" && rs.kind === "low") {
        const neck = (t1.price + t2.price) / 2;
        if (hd.price < Math.min(ls.price, rs.price) - 0.5 * a && Math.abs(ls.price - rs.price) <= 1.0 * a && neck - hd.price >= 2 * a) {
          const c = firstCloseAbove(bars, rs.index, Math.max(t1.price, t2.price));
          if (recent(c) && !bars.slice(rs.index + 1, c).some((b) => b.l < rs.price)) {
            out.push({ kind: "inverse_head_shoulders", confirmIndex: c, neckline: neck, invalidation: rs.price, target: neck + (neck - hd.price) });
          }
        }
      }
    }
    // Cup & handle: rim high, cup low, rim high, then a shallow handle.
    const [lr, cup, rr] = [piv[k - 2]!, piv[k - 1]!, piv[k]!];
    if (lr.kind === "high" && cup.kind === "low" && rr.kind === "high") {
      const rim = Math.max(lr.price, rr.price);
      const depth = Math.min(lr.price, rr.price) - cup.price;
      if (Math.abs(lr.price - rr.price) <= 1.0 * a && depth >= 3 * a && rr.index - lr.index >= 10) {
        const c = firstCloseAbove(bars, rr.index, rim);
        if (recent(c) && c - rr.index >= 2) {
          const handleLow = Math.min(...bars.slice(rr.index + 1, c).map((b) => b.l));
          const handleDepth = rr.price - handleLow;
          if (handleDepth > 0.15 * depth && handleDepth <= 0.5 * depth) {
            out.push({ kind: "cup_handle", confirmIndex: c, neckline: rim, invalidation: handleLow, target: rim + depth });
          }
        }
      }
    }
  }
  return out;
}

/**
 * The most recently confirmed pattern on closed thesis-timeframe bars that is
 * still live: not expired, not invalidated and target not yet reached.
 */
export function detectThesis(htf: Bar[], tfMs: number, p: MtfParams = MTF_DEFAULTS): Thesis | null {
  const n = htf.length;
  if (n < 40) return null;
  const found: Thesis[] = [];
  for (const r of bullish(htf, p)) {
    found.push({ kind: r.kind, side: "buy", confirmedAt: htf[r.confirmIndex]!.t, expiresAt: htf[r.confirmIndex]!.t + (p.maxAgeBars + 1) * tfMs, neckline: r.neckline, invalidation: r.invalidation, target: r.target });
  }
  const flip: Record<Raw["kind"], PatternKind> = { double_bottom: "double_top", inverse_head_shoulders: "head_shoulders", cup_handle: "inverse_cup_handle" };
  for (const r of bullish(mirror(htf), p)) {
    found.push({ kind: flip[r.kind], side: "sell", confirmedAt: htf[r.confirmIndex]!.t, expiresAt: htf[r.confirmIndex]!.t + (p.maxAgeBars + 1) * tfMs, neckline: -r.neckline, invalidation: -r.invalidation, target: -r.target });
  }
  found.sort((x, y) => y.confirmedAt - x.confirmedAt);
  for (const th of found) {
    const after = htf.filter((b) => b.t > th.confirmedAt);
    const dead = th.side === "buy" ? after.some((b) => b.l <= th.invalidation || b.h >= th.target) : after.some((b) => b.h >= th.invalidation || b.l <= th.target);
    if (!dead) return th;
  }
  return null;
}

/** 5m break-of-structure entry in the thesis direction, or null. */
export function ltfEntry(th: Thesis, ltf: Bar[], p: MtfParams = MTF_DEFAULTS): TradeIdea | null {
  const n = ltf.length;
  if (n < 30) return null;
  const last = ltf[n - 1]!;
  if (last.t <= th.confirmedAt || last.t >= th.expiresAt) return null;
  const long = th.side === "buy";
  const bars = long ? ltf : mirror(ltf);
  const inv = long ? th.invalidation : -th.invalidation;
  const tgt = long ? th.target : -th.target;
  const piv = alternating(bars.slice(-150), p.ltfPivot);
  const off = Math.max(0, n - 150);
  // Most recent swing low (the pullback), then the swing high before it…
  let li = -1;
  for (let k = piv.length - 1; k >= 0; k--) if (piv[k]!.kind === "low") { li = k; break; }
  if (li < 1) return null;
  const swingLow = piv[li]!;
  const swingHigh = piv[li - 1]!;
  if (swingHigh.kind !== "high") return null;
  if (bars[swingLow.index + off]!.t <= th.confirmedAt) return null; // pullback must come after the HTF break
  if (swingLow.price <= inv) return null; // pullback broke the pattern
  // …and the first close above that swing high is the entry signal.
  const b = bars[n - 1]!;
  const prev = bars[n - 2]!;
  if (!(b.c > swingHigh.price && prev.c <= swingHigh.price)) return null;
  const a = atr(bars, 14)[n - 1]!;
  const stop = swingLow.price - (Number.isFinite(a) ? 0.1 * a : 0);
  const stopDistance = b.c - stop;
  const targetDistance = tgt - b.c;
  if (stopDistance <= 0 || targetDistance / stopDistance < p.minRewardRisk) return null;
  return {
    side: th.side,
    referencePrice: last.c,
    stopDistance,
    targetDistance,
    barTime: last.t,
    reason: `${PATTERN_LABEL[th.kind]} thesis (neckline ${round(th.neckline)}, target ${round(th.target)}); 5m break of structure ${long ? "above" : "below"} ${round(long ? swingHigh.price : -swingHigh.price)} after a pullback that held`,
  };
}

/** Thesis on the closed HTF bars + entry on the closed LTF bars. */
export function evaluateMtf(htf: Bar[], htfMs: number, ltf: Bar[], p: MtfParams = MTF_DEFAULTS): TradeIdea | null {
  const th = detectThesis(htf.slice(-300), htfMs, p);
  return th ? ltfEntry(th, ltf, p) : null;
}

/** Groups smaller bars into tfMs buckets (UTC-aligned), only complete-or-current buckets. Input ascending. */
export function aggregate(bars: Bar[], tfMs: number): Bar[] {
  const out: Bar[] = [];
  for (const b of bars) {
    const t = Math.floor(b.t / tfMs) * tfMs;
    const last = out[out.length - 1];
    if (last && last.t === t) {
      last.h = Math.max(last.h, b.h);
      last.l = Math.min(last.l, b.l);
      last.c = b.c;
    } else out.push({ t, o: b.o, h: b.h, l: b.l, c: b.c });
  }
  return out;
}

function round(n: number): string {
  const a = Math.abs(n);
  return n.toFixed(a >= 1000 ? 1 : a >= 10 ? 2 : 5);
}
