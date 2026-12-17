// Candlestick knowledge for the bots: the classic patterns, what each one
// means, and, more important than the shape, WHERE it printed.
//
// A hammer in the middle of nowhere means little. A hammer after a selloff,
// at support (an S/R zone, the volume profile's value-area low or POC, or the
// 20/50 SMA), on a full-size candle with volume, and then confirmed by the next
// candle closing higher, is a trade. readCandles() scores every pattern on that
// context; only in-context patterns count as signals or confluence.
//
// Used three ways:
//   - confluence tag "candles" (measured per lane like the others, confluence.ts);
//   - the "Candles at key levels" playbook (evaluateCandleConfluence), which the
//     pipeline backtests per symbol and only trades where it has an edge;
//   - the reason text on orders, so you can see what the bot read.
// Pure: no I/O. Tested in candles.test.ts.

import { atr, swingPivots, srZones, type Bar, type TradeIdea } from "./strategy.js";
import { relativeVolume, volumeProfile, type VBar } from "./volume.js";
import { rangeProfileLevels } from "./rangeProfile.js";

export type CandleKind = "reversal" | "continuation" | "indecision";

export interface CandleDef {
  name: string;
  /** +1 bullish, −1 bearish, 0 neutral. */
  bias: 1 | -1 | 0;
  kind: CandleKind;
  bars: 1 | 2 | 3;
  /** Base reliability 0–1 before context. */
  reliability: number;
  meaning: string;
}

/** The book: every pattern the bots know. */
export const CANDLE_BOOK = {
  hammer: { name: "Hammer", bias: 1, kind: "reversal", bars: 1, reliability: 0.55, meaning: "Sellers pushed price down hard, buyers took it all back by the close. After a decline, at support, it marks rejection of lower prices." },
  hanging_man: { name: "Hanging man", bias: -1, kind: "reversal", bars: 1, reliability: 0.45, meaning: "Hammer shape after a rally: selling showed up inside the bar. A warning at resistance; needs a lower close next to mean anything." },
  inverted_hammer: { name: "Inverted hammer", bias: 1, kind: "reversal", bars: 1, reliability: 0.45, meaning: "After a decline, buyers probed higher; sellers pushed back but couldn't make new lows. Needs a higher close next." },
  shooting_star: { name: "Shooting star", bias: -1, kind: "reversal", bars: 1, reliability: 0.55, meaning: "After a rally, buyers spiked price up and got rejected back to the open. At resistance it marks rejection of higher prices." },
  dragonfly_doji: { name: "Dragonfly doji", bias: 1, kind: "reversal", bars: 1, reliability: 0.45, meaning: "Open, high and close together with a long lower wick: lows rejected. Bullish at support." },
  gravestone_doji: { name: "Gravestone doji", bias: -1, kind: "reversal", bars: 1, reliability: 0.45, meaning: "Open, low and close together with a long upper wick: highs rejected. Bearish at resistance." },
  doji: { name: "Doji", bias: 0, kind: "indecision", bars: 1, reliability: 0.3, meaning: "Open equals close: buyers and sellers in balance. After a strong move it says the move is tiring; wait for the next candle." },
  spinning_top: { name: "Spinning top", bias: 0, kind: "indecision", bars: 1, reliability: 0.25, meaning: "Small body, wicks both sides: indecision. Not a signal on its own." },
  bull_marubozu: { name: "Bullish marubozu", bias: 1, kind: "continuation", bars: 1, reliability: 0.5, meaning: "Opened at the low, closed at the high, no wicks: buyers in full control. Favors continuation." },
  bear_marubozu: { name: "Bearish marubozu", bias: -1, kind: "continuation", bars: 1, reliability: 0.5, meaning: "Opened at the high, closed at the low: sellers in full control. Favors continuation." },
  bull_engulfing: { name: "Bullish engulfing", bias: 1, kind: "reversal", bars: 2, reliability: 0.65, meaning: "A green body swallows the prior red body: buyers overwhelmed sellers. Strong after a decline into support." },
  bear_engulfing: { name: "Bearish engulfing", bias: -1, kind: "reversal", bars: 2, reliability: 0.65, meaning: "A red body swallows the prior green body: sellers overwhelmed buyers. Strong after a rally into resistance." },
  bull_harami: { name: "Bullish harami", bias: 1, kind: "reversal", bars: 2, reliability: 0.45, meaning: "A small candle inside a big red body: selling pressure stalled. Needs confirmation." },
  bear_harami: { name: "Bearish harami", bias: -1, kind: "reversal", bars: 2, reliability: 0.45, meaning: "A small candle inside a big green body: buying pressure stalled. Needs confirmation." },
  piercing_line: { name: "Piercing line", bias: 1, kind: "reversal", bars: 2, reliability: 0.55, meaning: "After a big red candle, a green one opens at/below its close and closes past its midpoint: buyers reclaimed half the drop." },
  dark_cloud: { name: "Dark cloud cover", bias: -1, kind: "reversal", bars: 2, reliability: 0.55, meaning: "After a big green candle, a red one opens at/above its close and closes below its midpoint: sellers took back half the rally." },
  tweezer_bottom: { name: "Tweezer bottom", bias: 1, kind: "reversal", bars: 2, reliability: 0.5, meaning: "Two candles with matching lows, red then green: the same price was defended twice." },
  tweezer_top: { name: "Tweezer top", bias: -1, kind: "reversal", bars: 2, reliability: 0.5, meaning: "Two candles with matching highs, green then red: the same price was rejected twice." },
  morning_star: { name: "Morning star", bias: 1, kind: "reversal", bars: 3, reliability: 0.7, meaning: "Big red, a small pause candle, then a big green closing into the first body: selling exhausted, buyers took over." },
  evening_star: { name: "Evening star", bias: -1, kind: "reversal", bars: 3, reliability: 0.7, meaning: "Big green, a small pause candle, then a big red closing into the first body: buying exhausted, sellers took over." },
  three_soldiers: { name: "Three white soldiers", bias: 1, kind: "continuation", bars: 3, reliability: 0.6, meaning: "Three strong green candles, each closing higher: steady buying, trend likely continues." },
  three_crows: { name: "Three black crows", bias: -1, kind: "continuation", bars: 3, reliability: 0.6, meaning: "Three strong red candles, each closing lower: steady selling, trend likely continues." },
  three_inside_up: { name: "Three inside up", bias: 1, kind: "reversal", bars: 3, reliability: 0.6, meaning: "A bullish harami confirmed by a third candle closing above the first candle's open." },
  three_inside_down: { name: "Three inside down", bias: -1, kind: "reversal", bars: 3, reliability: 0.6, meaning: "A bearish harami confirmed by a third candle closing below the first candle's open." },
  // Liquidity grabs (Dec 16, owner: prioritise them): found by readSweepAt, not by shape alone,
  // because they need the pool of stops they ran. The most reliable reversal read the bots have.
  liquidity_grab_bull: { name: "Liquidity grab (lows swept)", bias: 1, kind: "reversal", bars: 1, reliability: 0.72, meaning: "Price ran the stops under a swing low on a long lower wick, then closed back above it: the sell-side liquidity was taken and buyers stepped in. A reversal signal, strongest after a drop into support." },
  liquidity_grab_bear: { name: "Liquidity grab (highs swept)", bias: -1, kind: "reversal", bars: 1, reliability: 0.72, meaning: "Price ran the stops above a swing high on a long upper wick, then closed back below it: the buy-side liquidity was taken and sellers stepped in. A reversal signal, strongest after a rally into resistance." },
} as const satisfies Record<string, CandleDef>;
export type CandleKey = keyof typeof CANDLE_BOOK;

export const CANDLE_RULES = {
  atrPeriod: 14,
  /** Bars before the pattern used to judge the move into it. */
  trendBars: 8,
  /** Reversal patterns need at least this much move (ATR) into them. */
  minTrendAtr: 1,
  /** "At a level": pattern extreme within this many ATR of one. */
  levelAtr: 0.5,
  /** Pattern must span at least this many ATR to matter (1-bar patterns: half). */
  minSizeAtr: 0.7,
  /** In context = score at or above this. */
  minScore: 0.6,
  /** Long-wick rejection: the rejecting wick is at least this share of the candle (bonus). */
  longWick: 0.66,
  longWickBonus: 0.1,
  /** Liquidity grab: pools = swing highs/lows (pivot strength) in the last `sweepLookback` bars. */
  sweepPivot: 3,
  sweepLookback: 60,
  /** The wick must run at least this far past the pool (ATR), and the close come back inside. */
  sweepMinPierceAtr: 0.05,
  /** …on a long wick: ≥ this share of the range and ≥ 1.5× the body, on a candle ≥ this ATR. */
  sweepWickShare: 0.5,
  sweepMinRangeAtr: 0.8,
} as const;

export interface Sweep {
  bias: 1 | -1;
  /** The pool that was run (price) and how many swing points sat there. */
  pool: number;
  touches: number;
  /** Wick tip (the stop goes past it). */
  tip: number;
  wickShare: number;
}

/**
 * Liquidity grab at bar i: its wick runs past a resting pool of stops (a swing high or
 * low from the last `sweepLookback` bars not taken out since), and the bar closes back
 * on the other side, on a long rejecting wick. Equal highs / lows (2+ swing points within
 * 0.1 ATR) count as a deeper pool. Pure.
 */
export function readSweepAt(bars: Bar[], i: number, a: number): Sweep | null {
  const b = bars[i];
  if (!b || !(a > 0)) return null;
  const x = anat(b);
  if (x.range < CANDLE_RULES.sweepMinRangeAtr * a) return null;
  const from = Math.max(0, i - CANDLE_RULES.sweepLookback);
  const piv = swingPivots(bars.slice(from, i), CANDLE_RULES.sweepPivot);
  let best: Sweep | null = null;
  for (const side of [1, -1] as const) {
    // side 1 = lows swept (bullish), −1 = highs swept (bearish)
    const wick = side === 1 ? x.lower : x.upper;
    if (wick < CANDLE_RULES.sweepWickShare * x.range || wick < 1.5 * x.body) continue;
    const pools = piv
      .filter((p) => (side === 1 ? p.kind === "low" : p.kind === "high"))
      .map((p) => ({ price: p.price, at: from + p.index }))
      // Still resting: nothing between the pivot and this bar traded through it.
      .filter((p) => bars.slice(p.at + 1, i).every((q) => (side === 1 ? q.l > p.price : q.h < p.price)))
      // Run by this bar's wick, and closed back inside.
      .filter((p) => (side === 1 ? b.l <= p.price - CANDLE_RULES.sweepMinPierceAtr * a && b.c > p.price : b.h >= p.price + CANDLE_RULES.sweepMinPierceAtr * a && b.c < p.price));
    if (!pools.length) continue;
    // The deepest pool run (furthest from the close), and how many swing points sat with it.
    const pool = pools.reduce((m, p) => (side === 1 ? (p.price < m.price ? p : m) : p.price > m.price ? p : m));
    const touches = pools.filter((p) => Math.abs(p.price - pool.price) <= 0.1 * a).length;
    const s: Sweep = { bias: side, pool: pool.price, touches, tip: side === 1 ? b.l : b.h, wickShare: wick / x.range };
    if (!best || s.wickShare > best.wickShare) best = s;
  }
  return best;
}

interface Anatomy {
  o: number;
  h: number;
  l: number;
  c: number;
  range: number;
  body: number;
  upper: number;
  lower: number;
  bull: boolean;
  bear: boolean;
}

function anat(b: Bar): Anatomy {
  const range = Math.max(1e-12, b.h - b.l);
  return { o: b.o, h: b.h, l: b.l, c: b.c, range, body: Math.abs(b.c - b.o), upper: b.h - Math.max(b.o, b.c), lower: Math.min(b.o, b.c) - b.l, bull: b.c > b.o, bear: b.c < b.o };
}

/** Raw shape matches ending at bar i (no context). `trend` = move into the pattern in ATR (+ up, − down). */
export function shapesAt(bars: Bar[], i: number, trend: number, a: number): CandleKey[] {
  const out: CandleKey[] = [];
  const b = anat(bars[i]!);
  const up = trend > 0;
  // ── one candle
  const doji = b.body <= 0.1 * b.range;
  if (doji && b.upper <= 0.1 * b.range && b.lower >= 0.6 * b.range) out.push("dragonfly_doji");
  else if (doji && b.lower <= 0.1 * b.range && b.upper >= 0.6 * b.range) out.push("gravestone_doji");
  else if (doji) out.push("doji");
  if (!doji && b.body <= 0.35 * b.range && b.lower >= 2 * b.body && b.lower >= 0.55 * b.range && b.upper <= 0.15 * b.range) out.push(up ? "hanging_man" : "hammer");
  if (!doji && b.body <= 0.35 * b.range && b.upper >= 2 * b.body && b.upper >= 0.55 * b.range && b.lower <= 0.15 * b.range) out.push(up ? "shooting_star" : "inverted_hammer");
  if (b.body >= 0.9 * b.range && b.range >= 0.7 * a) out.push(b.bull ? "bull_marubozu" : "bear_marubozu");
  if (!doji && b.body <= 0.3 * b.range && b.upper >= 0.25 * b.range && b.lower >= 0.25 * b.range) out.push("spinning_top");
  if (i < 1) return out;
  // ── two candles
  const p = anat(bars[i - 1]!);
  if (p.bear && b.bull && b.o <= p.c && b.c >= p.o && b.body > p.body) out.push("bull_engulfing");
  if (p.bull && b.bear && b.o >= p.c && b.c <= p.o && b.body > p.body) out.push("bear_engulfing");
  const inside = Math.max(b.o, b.c) <= Math.max(p.o, p.c) && Math.min(b.o, b.c) >= Math.min(p.o, p.c) && b.body <= 0.5 * p.body;
  if (p.bear && p.body >= 0.6 * p.range && inside) out.push("bull_harami");
  if (p.bull && p.body >= 0.6 * p.range && inside) out.push("bear_harami");
  const pMid = (p.o + p.c) / 2;
  if (p.bear && p.body >= 0.6 * p.range && b.bull && b.o <= p.c && b.c > pMid && b.c < p.o) out.push("piercing_line");
  if (p.bull && p.body >= 0.6 * p.range && b.bear && b.o >= p.c && b.c < pMid && b.c > p.o) out.push("dark_cloud");
  if (p.bear && b.bull && Math.abs(p.l - b.l) <= 0.05 * a) out.push("tweezer_bottom");
  if (p.bull && b.bear && Math.abs(p.h - b.h) <= 0.05 * a) out.push("tweezer_top");
  if (i < 2) return out;
  // ── three candles
  const f = anat(bars[i - 2]!);
  const fMid = (f.o + f.c) / 2;
  if (f.bear && f.body >= 0.6 * f.range && f.body >= 0.5 * a && p.body <= 0.3 * f.body && b.bull && b.c > fMid) out.push("morning_star");
  if (f.bull && f.body >= 0.6 * f.range && f.body >= 0.5 * a && p.body <= 0.3 * f.body && b.bear && b.c < fMid) out.push("evening_star");
  const strong = (x: Anatomy) => x.body >= 0.5 * x.range;
  if (f.bull && p.bull && b.bull && strong(f) && strong(p) && strong(b) && p.c > f.c && b.c > p.c && p.o >= f.o && p.o <= f.c && b.o >= p.o && b.o <= p.c) out.push("three_soldiers");
  if (f.bear && p.bear && b.bear && strong(f) && strong(p) && strong(b) && p.c < f.c && b.c < p.c && p.o <= f.o && p.o >= f.c && b.o <= p.o && b.o >= p.c) out.push("three_crows");
  const insideFP = Math.max(p.o, p.c) <= Math.max(f.o, f.c) && Math.min(p.o, p.c) >= Math.min(f.o, f.c) && p.body <= 0.5 * f.body;
  if (f.bear && f.body >= 0.6 * f.range && insideFP && b.bull && b.c > f.o) out.push("three_inside_up");
  if (f.bull && f.body >= 0.6 * f.range && insideFP && b.bear && b.c < f.o) out.push("three_inside_down");
  return out;
}

export interface CandleRead {
  key: CandleKey;
  name: string;
  bias: 1 | -1 | 0;
  kind: CandleKind;
  meaning: string;
  /** Index of the pattern's last bar. */
  index: number;
  /** Pattern extremes (for stops). */
  high: number;
  low: number;
  context: { trendAtr: number; level: string | null; sizeAtr: number; rvol: number | null };
  score: number;
  inContext: boolean;
  /** One line: "Hammer after a 2.1 ATR drop, at support 18450 (VAL), RVOL 1.6x". */
  why: string;
}

export interface Level {
  price: number;
  label: string;
}

/** Key levels: S/R zones, the session volume profile, 20/50 SMA, and the month / week fixed-range profiles. */
export function keyLevels(bars: VBar[], a: number): Level[] {
  const out: Level[] = [];
  for (const z of srZones(swingPivots(bars, 3), a * 0.5).filter((z) => z.touches >= 2)) out.push({ price: z.mid, label: `S/R ×${z.touches}` });
  const prof = volumeProfile(bars.slice(-120));
  if (prof) out.push({ price: prof.poc, label: "POC" }, { price: prof.vah, label: "VAH" }, { price: prof.val, label: "VAL" });
  for (const n of [20, 50]) {
    if (bars.length >= n) out.push({ price: bars.slice(-n).reduce((s, b) => s + b.c, 0) / n, label: `SMA${n}` });
  }
  // Fixed-range volume profiles over the past month and week (rangeProfile.ts), as of this bar's close.
  const last = bars[bars.length - 1];
  if (last) {
    const tf = bars.length >= 2 ? Math.max(60_000, last.t - bars[bars.length - 2]!.t) : 300_000;
    out.push(...rangeProfileLevels(last.t + tf));
  }
  return out;
}

/** Every pattern ending at bar i, scored on its context. */
export function readCandlesAt(bars: VBar[], i: number, levels?: Level[]): CandleRead[] {
  if (i < CANDLE_RULES.trendBars + CANDLE_RULES.atrPeriod + 2) return [];
  const a = atr(bars.slice(0, i + 1), CANDLE_RULES.atrPeriod).at(-1);
  if (!a || !Number.isFinite(a) || a <= 0) return [];
  const lv = levels ?? keyLevels(bars.slice(0, i + 1), a);
  const rv = relativeVolume(bars.slice(0, i + 1));
  const out: CandleRead[] = [];
  for (const nBars of [1, 2, 3] as const) {
    const start = i - nBars + 1;
    const before = start - 1;
    const trendAtr = (bars[before]!.c - bars[before - CANDLE_RULES.trendBars]!.c) / a;
    for (const key of shapesAt(bars, i, trendAtr, a)) {
      const def: CandleDef = CANDLE_BOOK[key];
      if (def.bars !== nBars) continue;
      const seg = bars.slice(start, i + 1);
      const high = Math.max(...seg.map((b) => b.h));
      const low = Math.min(...seg.map((b) => b.l));
      const sizeAtr = (high - low) / a;
      // Location: the extreme that did the rejecting, near a key level.
      const probe = def.bias > 0 ? low : def.bias < 0 ? high : seg[seg.length - 1]!.c;
      let level: Level | null = null;
      for (const l of lv) if (Math.abs(l.price - probe) <= CANDLE_RULES.levelAtr * a && (!level || Math.abs(l.price - probe) < Math.abs(level.price - probe))) level = l;
      let score = def.reliability;
      const intoMove = -def.bias * trendAtr; // reversal: the move it reverses must exist
      if (def.kind === "reversal") score += intoMove >= CANDLE_RULES.minTrendAtr ? 0.15 : -0.25;
      if (def.kind === "continuation") score += def.bias * trendAtr > 0 ? 0.1 : -0.1;
      score += level ? 0.2 : -0.15;
      score += sizeAtr >= (nBars === 1 ? CANDLE_RULES.minSizeAtr / 2 : CANDLE_RULES.minSizeAtr) ? 0.05 : -0.2;
      if (rv !== null) score += rv >= 1.2 ? 0.1 : rv < 0.6 ? -0.1 : 0;
      // Long rejecting wick on a one-candle reversal (hammer, star, dragonfly / gravestone): prioritised.
      let longWick = false;
      if (nBars === 1 && def.kind === "reversal" && def.bias !== 0) {
        const x = anat(bars[i]!);
        const w = def.bias > 0 ? x.lower : x.upper;
        if (w >= CANDLE_RULES.longWick * x.range) {
          score += CANDLE_RULES.longWickBonus;
          longWick = true;
        }
      }
      const inContext = def.bias !== 0 && score >= CANDLE_RULES.minScore;
      const why =
        `${def.name}` +
        (def.kind === "reversal" ? ` after a ${Math.abs(trendAtr).toFixed(1)} ATR ${trendAtr < 0 ? "drop" : "rally"}` : "") +
        (longWick ? ", long rejecting wick" : "") +
        (level ? `, at ${level.label} ${Number(level.price.toPrecision(6))}` : ", away from key levels") +
        (rv !== null ? `, RVOL ${rv.toFixed(1)}x` : "");
      out.push({ key, name: def.name, bias: def.bias, kind: def.kind, meaning: def.meaning, index: i, high, low, context: { trendAtr, level: level ? `${level.label} ${Number(level.price.toPrecision(6))}` : null, sizeAtr, rvol: rv }, score: Number(score.toFixed(2)), inContext, why });
    }
  }
  // Liquidity grab on bar i (needs the pools, so not a plain shape).
  const sw = readSweepAt(bars, i, a);
  if (sw) {
    const key: CandleKey = sw.bias > 0 ? "liquidity_grab_bull" : "liquidity_grab_bear";
    const def: CandleDef = CANDLE_BOOK[key];
    const before = i - 1;
    const trendAtr = (bars[before]!.c - bars[before - CANDLE_RULES.trendBars]!.c) / a;
    const b = bars[i]!;
    const sizeAtr = (b.h - b.l) / a;
    let score = def.reliability + 0.2; // at its own level: the pool it ran
    score += -def.bias * trendAtr >= CANDLE_RULES.minTrendAtr ? 0.15 : -0.1; // a grab against the move into it
    if (sw.touches >= 2) score += 0.05; // equal highs / lows: a deeper pool
    if (sw.wickShare >= CANDLE_RULES.longWick) score += CANDLE_RULES.longWickBonus;
    // A key level near the swept pool (S/R, profile, SMA) adds to it.
    const near = lv.find((l) => Math.abs(l.price - sw.pool) <= CANDLE_RULES.levelAtr * a);
    if (near) score += 0.05;
    if (rv !== null) score += rv >= 1.2 ? 0.1 : rv < 0.6 ? -0.1 : 0;
    const poolLabel = `${sw.touches >= 2 ? `equal ${sw.bias > 0 ? "lows" : "highs"} ×${sw.touches}` : `swing ${sw.bias > 0 ? "low" : "high"}`} ${Number(sw.pool.toPrecision(6))}`;
    out.push({
      key,
      name: def.name,
      bias: def.bias,
      kind: def.kind,
      meaning: def.meaning,
      index: i,
      high: b.h,
      low: b.l,
      context: { trendAtr, level: poolLabel, sizeAtr, rvol: rv },
      score: Number(score.toFixed(2)),
      inContext: score >= CANDLE_RULES.minScore,
      why: `${def.name}: ran the ${poolLabel} and closed back ${sw.bias > 0 ? "above" : "below"} it on a ${Math.round(sw.wickShare * 100)}% wick${Math.abs(trendAtr) >= 0.5 ? ` after a ${Math.abs(trendAtr).toFixed(1)} ATR ${trendAtr < 0 ? "drop" : "rally"}` : ""}${near ? `, at ${near.label}` : ""}${rv !== null ? `, RVOL ${rv.toFixed(1)}x` : ""}`,
    });
  }
  return out.sort((x, y) => y.score - x.score);
}

/** Confluence tag: does the latest in-context pattern (last 3 bars) agree with the side? */
export function candleTag(bars: VBar[], side: "buy" | "sell"): boolean | null {
  const dir = side === "buy" ? 1 : -1;
  const n = bars.length;
  if (n < 30) return null;
  const a = atr(bars, CANDLE_RULES.atrPeriod).at(-1);
  if (!a) return null;
  const lv = keyLevels(bars, a);
  // The most recent in-context pattern speaks for the chart (a hammer after
  // three black crows is the newer information).
  for (let i = n - 1; i >= Math.max(0, n - 3); i--) {
    const reads = readCandlesAt(bars, i, lv).filter((r) => r.inContext);
    if (!reads.length) continue;
    const net = reads.reduce((s, r) => s + r.bias * r.score, 0);
    return net * dir > 0 ? true : net * dir < 0 ? false : null;
  }
  return null;
}

/**
 * Playbook: an in-context reversal or continuation pattern, CONFIRMED by the
 * next candle (closes beyond the pattern's last candle in its direction).
 * Stop beyond the pattern's extreme; target the next level the other side,
 * if it's at least 1.5R away, else 2R.
 */
export function evaluateCandleConfluence(bars: VBar[]): TradeIdea | null {
  const n = bars.length;
  if (n < 60) return null;
  const conf = bars[n - 1]!;
  const a = atr(bars, CANDLE_RULES.atrPeriod).at(-1);
  if (!a || !Number.isFinite(a)) return null;
  const lv = keyLevels(bars.slice(0, n - 1), a);
  const reads = readCandlesAt(bars, n - 2, lv).filter((r) => r.inContext && r.kind !== "indecision");
  const best = reads[0];
  if (!best) return null;
  const last = bars[n - 2]!;
  const dir = best.bias;
  const confirmed = dir > 0 ? conf.c > conf.o && conf.c > Math.max(last.o, last.c) : conf.c < conf.o && conf.c < Math.min(last.o, last.c);
  if (!confirmed) return null;
  const entry = conf.c;
  const stopPx = dir > 0 ? Math.min(best.low, conf.l) - 0.1 * a : Math.max(best.high, conf.h) + 0.1 * a;
  const stopDistance = Math.abs(entry - stopPx);
  if (stopDistance < 0.4 * a || stopDistance > 3 * a) return null;
  const beyond = lv.map((l) => l.price).filter((p) => (dir > 0 ? p > entry : p < entry)).sort((x, y) => (dir > 0 ? x - y : y - x));
  const next = beyond.find((p) => Math.abs(p - entry) >= 1.5 * stopDistance);
  return {
    side: dir > 0 ? "buy" : "sell",
    referencePrice: entry,
    stopDistance,
    ...(next !== undefined && Math.abs(next - entry) <= 4 * stopDistance ? { targetDistance: Math.abs(next - entry) } : {}),
    barTime: conf.t,
    reason: `${best.why}; confirmed by the next candle closing ${dir > 0 ? "higher" : "lower"}. ${best.meaning}`,
  };
}

/** Candlestick playbook: the same evaluator live and in backtests. */
export const CANDLE_EVALUATOR = { evaluate: evaluateCandleConfluence, warmup: 80, window: 240 };

/**
 * Playbook: a liquidity grab reversal (readSweepAt), in context, on the last closed bar.
 * The grab's own close back inside is the confirmation: enter on it, stop past the wick's
 * tip, target the nearest resting pool or key level the other side (1.5R+, up to 4R), else 2R.
 */
export function evaluateLiquidityGrab(bars: VBar[]): TradeIdea | null {
  const n = bars.length;
  if (n < 80) return null;
  const a = atr(bars, CANDLE_RULES.atrPeriod).at(-1);
  if (!a || !Number.isFinite(a)) return null;
  const lv = keyLevels(bars.slice(0, n - 1), a);
  const read = readCandlesAt(bars, n - 1, lv).find((r) => r.inContext && (r.key === "liquidity_grab_bull" || r.key === "liquidity_grab_bear"));
  if (!read) return null;
  const last = bars[n - 1]!;
  const dir = read.bias;
  const entry = last.c;
  const stopPx = dir > 0 ? last.l - 0.1 * a : last.h + 0.1 * a;
  const stopDistance = Math.abs(entry - stopPx);
  if (stopDistance < 0.3 * a || stopDistance > 3 * a) return null;
  // Targets: key levels and the opposite swing pools.
  const piv = swingPivots(bars.slice(-CANDLE_RULES.sweepLookback, -1), CANDLE_RULES.sweepPivot).filter((p) => (dir > 0 ? p.kind === "high" : p.kind === "low")).map((p) => p.price);
  const beyond = [...lv.map((l) => l.price), ...piv].filter((p) => (dir > 0 ? p > entry : p < entry)).sort((x, y) => (dir > 0 ? x - y : y - x));
  const next = beyond.find((p) => Math.abs(p - entry) >= 1.5 * stopDistance);
  return {
    side: dir > 0 ? "buy" : "sell",
    referencePrice: entry,
    stopDistance,
    ...(next !== undefined && Math.abs(next - entry) <= 4 * stopDistance ? { targetDistance: Math.abs(next - entry) } : {}),
    barTime: last.t,
    reason: `${read.why}. ${read.meaning}`,
  };
}

export const LIQUIDITY_GRAB_EVALUATOR = { evaluate: evaluateLiquidityGrab, warmup: 100, window: 300 };
