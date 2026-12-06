// Pure strategy logic for the admin auto-trader. No I/O and no imports, so
// it can be unit tested directly (see strategy.test.ts).

export interface Bar {
  /** Bar open time, ms since epoch. */
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
}

export type Side = "buy" | "sell";

export interface EmaCrossParams {
  fastPeriod: number;
  slowPeriod: number;
  /** 0 disables the trend filter. */
  trendPeriod: number;
  atrPeriod: number;
  stopAtrMultiple: number;
  rewardRiskRatio: number;
  direction: "both" | "long" | "short";
}

export interface TradeIdea {
  side: Side;
  /** Close of the signal bar; the real fill will be the market price. */
  referencePrice: number;
  /** Distance from entry to stop, in price units. */
  stopDistance: number;
  /**
   * Distance from entry to take profit, in price units, when the strategy
   * picks a structural target (e.g. the next resistance zone). If absent the
   * runner uses stopDistance × rewardRiskRatio.
   */
  targetDistance?: number;
  /** Open time of the bar that produced the signal. */
  barTime: number;
  reason: string;
}

/** Exponential moving average, seeded with the SMA of the first `period` values. */
export function ema(values: number[], period: number): number[] {
  const out: number[] = new Array(values.length).fill(NaN);
  if (period <= 0 || values.length < period) return out;
  let sum = 0;
  for (let i = 0; i < period; i++) sum += values[i];
  let prev = sum / period;
  out[period - 1] = prev;
  const k = 2 / (period + 1);
  for (let i = period; i < values.length; i++) {
    prev = values[i] * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

/** Wilder's Average True Range. */
export function atr(bars: Bar[], period: number): number[] {
  const out: number[] = new Array(bars.length).fill(NaN);
  if (period <= 0 || bars.length <= period) return out;
  const tr: number[] = bars.map((b, i) => {
    if (i === 0) return b.h - b.l;
    const pc = bars[i - 1].c;
    return Math.max(b.h - b.l, Math.abs(b.h - pc), Math.abs(b.l - pc));
  });
  let sum = 0;
  for (let i = 1; i <= period; i++) sum += tr[i];
  let prev = sum / period;
  out[period] = prev;
  for (let i = period + 1; i < bars.length; i++) {
    prev = (prev * (period - 1) + tr[i]) / period;
    out[i] = prev;
  }
  return out;
}

/** Timeframe string → bar length in ms. Returns null for unknown values. */
export function timeframeMs(tf: string): number | null {
  const m = /^(\d+)(m|H|D|W)$/.exec(tf);
  if (!m) return null;
  const n = Number(m[1]);
  const unit = { m: 60_000, H: 3_600_000, D: 86_400_000, W: 604_800_000 }[m[2] as "m" | "H" | "D" | "W"];
  return n * unit;
}

/**
 * Drops the still-forming bar so signals only fire on closed candles.
 * A bar is closed once now >= its open time + its length.
 */
export function closedBars(bars: Bar[], tfMs: number, now: number): Bar[] {
  const sorted = [...bars].sort((a, b) => a.t - b.t);
  while (sorted.length && sorted[sorted.length - 1].t + tfMs > now) sorted.pop();
  return sorted;
}

/**
 * EMA crossover on the last closed bar.
 *  - Long when the fast EMA crosses above the slow EMA (and price is above
 *    the trend EMA, if the filter is on).
 *  - Short on the mirror image.
 *  - Stop = ATR × multiple away from the close. Take profit is set by the
 *    caller as stopDistance × rewardRiskRatio.
 * Returns null when there's no fresh cross or not enough history.
 */
export function evaluateEmaCross(bars: Bar[], p: EmaCrossParams): TradeIdea | null {
  if (p.fastPeriod >= p.slowPeriod) return null;
  const need = Math.max(p.slowPeriod, p.trendPeriod, p.atrPeriod + 1) + 2;
  if (bars.length < need) return null;

  const closes = bars.map((b) => b.c);
  const fast = ema(closes, p.fastPeriod);
  const slow = ema(closes, p.slowPeriod);
  const trend = p.trendPeriod > 0 ? ema(closes, p.trendPeriod) : null;
  const atrs = atr(bars, p.atrPeriod);

  const i = bars.length - 1;
  const prevDiff = fast[i - 1] - slow[i - 1];
  const diff = fast[i] - slow[i];
  const a = atrs[i];
  if (![prevDiff, diff, a].every(Number.isFinite) || a <= 0) return null;

  const close = closes[i];
  let side: Side | null = null;
  if (prevDiff <= 0 && diff > 0) side = "buy";
  else if (prevDiff >= 0 && diff < 0) side = "sell";
  if (!side) return null;

  if (side === "buy" && p.direction === "short") return null;
  if (side === "sell" && p.direction === "long") return null;

  if (trend) {
    const tv = trend[i];
    if (!Number.isFinite(tv)) return null;
    if (side === "buy" && close <= tv) return null;
    if (side === "sell" && close >= tv) return null;
  }

  return {
    side,
    referencePrice: close,
    stopDistance: a * p.stopAtrMultiple,
    barTime: bars[i].t,
    reason: `EMA${p.fastPeriod} crossed ${side === "buy" ? "above" : "below"} EMA${p.slowPeriod}` +
      (trend ? ` with price ${side === "buy" ? "above" : "below"} EMA${p.trendPeriod}` : ""),
  };
}

// ══════════════════════════════════════════════════════════════════════════
// Support/resistance + fair value gap + RSI confluence ("smc_confluence")
// ══════════════════════════════════════════════════════════════════════════

/** Wilder's RSI. NaN until `period` changes are available. */
export function rsi(closes: number[], period: number): number[] {
  const out: number[] = new Array(closes.length).fill(NaN);
  if (period <= 0 || closes.length <= period) return out;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = closes[i] - closes[i - 1];
    if (d >= 0) gain += d;
    else loss -= d;
  }
  let avgG = gain / period;
  let avgL = loss / period;
  const val = () => (avgL === 0 ? (avgG === 0 ? 50 : 100) : 100 - 100 / (1 + avgG / avgL));
  out[period] = val();
  for (let i = period + 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    avgG = (avgG * (period - 1) + Math.max(d, 0)) / period;
    avgL = (avgL * (period - 1) + Math.max(-d, 0)) / period;
    out[i] = val();
  }
  return out;
}

export interface Pivot {
  index: number;
  price: number;
  kind: "high" | "low";
}

/**
 * Fractal swing points: a high with `strength` lower highs on each side (and
 * the mirror for lows). The last `strength` bars can't be confirmed yet, so
 * they never produce pivots — no lookahead.
 */
export function swingPivots(bars: Bar[], strength: number): Pivot[] {
  const out: Pivot[] = [];
  for (let i = strength; i < bars.length - strength; i++) {
    let isHigh = true;
    let isLow = true;
    for (let k = 1; k <= strength; k++) {
      if (bars[i - k].h >= bars[i].h || bars[i + k].h > bars[i].h) isHigh = false;
      if (bars[i - k].l <= bars[i].l || bars[i + k].l < bars[i].l) isLow = false;
      if (!isHigh && !isLow) break;
    }
    if (isHigh) out.push({ index: i, price: bars[i].h, kind: "high" });
    if (isLow) out.push({ index: i, price: bars[i].l, kind: "low" });
  }
  return out;
}

export interface Zone {
  low: number;
  high: number;
  mid: number;
  /** How many swing points formed this zone. More touches = stronger level. */
  touches: number;
  lastIndex: number;
}

/**
 * Clusters swing highs and lows (they're treated alike: old resistance
 * becomes support) whose prices sit within `tolerance` of each other.
 */
export function srZones(pivots: Pivot[], tolerance: number): Zone[] {
  const sorted = [...pivots].sort((a, b) => a.price - b.price);
  const zones: Zone[] = [];
  let cur: Pivot[] = [];
  const flush = () => {
    if (!cur.length) return;
    const prices = cur.map((p) => p.price);
    const low = Math.min(...prices);
    const high = Math.max(...prices);
    zones.push({ low, high, mid: (low + high) / 2, touches: cur.length, lastIndex: Math.max(...cur.map((p) => p.index)) });
    cur = [];
  };
  for (const p of sorted) {
    if (cur.length && p.price - cur[0].price > tolerance) flush();
    cur.push(p);
  }
  flush();
  return zones;
}

export interface Fvg {
  kind: "bull" | "bear";
  /** Index of the third candle (the gap is confirmed when it closes). */
  index: number;
  low: number;
  high: number;
  /** True once price has traded all the way through the gap. */
  filled: boolean;
}

/**
 * Three-candle fair value gaps (imbalances):
 *  bull: candle1.high < candle3.low → gap [c1.high, c3.low]
 *  bear: candle1.low  > candle3.high → gap [c3.high, c1.low]
 * Gaps smaller than `minSize` are ignored. A gap counts as filled when a
 * later bar trades through its far edge.
 */
export function findFvgs(bars: Bar[], minSize: number): Fvg[] {
  const out: Fvg[] = [];
  for (let i = 2; i < bars.length; i++) {
    const c1 = bars[i - 2];
    const c3 = bars[i];
    if (c3.l - c1.h >= minSize) out.push({ kind: "bull", index: i, low: c1.h, high: c3.l, filled: false });
    else if (c1.l - c3.h >= minSize) out.push({ kind: "bear", index: i, low: c3.h, high: c1.l, filled: false });
  }
  // Lowest low / highest high strictly after each bar, so the fill check is
  // one pass instead of a scan per gap (matters for long backtests).
  const n = bars.length;
  const minAfter = new Array<number>(n).fill(Infinity);
  const maxAfter = new Array<number>(n).fill(-Infinity);
  for (let j = n - 2; j >= 0; j--) {
    minAfter[j] = Math.min(minAfter[j + 1], bars[j + 1].l);
    maxAfter[j] = Math.max(maxAfter[j + 1], bars[j + 1].h);
  }
  for (const g of out) {
    g.filled = g.kind === "bull" ? minAfter[g.index] < g.low : maxAfter[g.index] > g.high;
  }
  return out;
}

export interface SmcParams {
  /** Trade only with the trend EMA (longs above, shorts below). 0 = off. */
  trendPeriod: number;
  atrPeriod: number;
  rsiPeriod: number;
  /** Longs need RSI to have dipped to/below this in the pullback; shorts mirror (100 − x). */
  rsiPullback: number;
  /** Bars on each side that confirm a swing point. */
  pivotStrength: number;
  /** How many bars back a fair value gap may have formed. */
  fvgLookback: number;
  /** Gap must be at least this × ATR to count. */
  minFvgAtr: number;
  /** Swing points within this × ATR merge into one zone; FVG must be this close to a zone. */
  zoneToleranceAtr: number;
  minZoneTouches: number;
  /** Stop goes this × ATR beyond the gap/zone. */
  stopBufferAtr: number;
  /** Skip if the next opposing zone is closer than this × stop distance. */
  minRewardRisk: number;
  /** Target when there's no opposing zone in range, as × stop distance. */
  fallbackRewardRisk: number;
  direction: "both" | "long" | "short";
}

export const DEFAULT_SMC_PARAMS: SmcParams = {
  trendPeriod: 200,
  atrPeriod: 14,
  rsiPeriod: 14,
  rsiPullback: 45,
  pivotStrength: 3,
  fvgLookback: 30,
  minFvgAtr: 0.25,
  zoneToleranceAtr: 0.5,
  minZoneTouches: 2,
  stopBufferAtr: 0.3,
  minRewardRisk: 1.5,
  fallbackRewardRisk: 2,
  direction: "both",
};

/** Bars needed before the strategy can produce a signal. */
export function smcWarmup(p: SmcParams): number {
  return Math.max(p.trendPeriod, p.atrPeriod + 1, p.rsiPeriod + 1, p.fvgLookback + p.pivotStrength * 2) + 5;
}

/**
 * Long setup on the last closed bar (shorts are the mirror image):
 *  1. Trend: close above the trend EMA.
 *  2. Imbalance: an unfilled bullish FVG formed in the last `fvgLookback` bars.
 *  3. Retest: this bar traded down into the gap and closed back above its
 *     bottom and above its own open (buyers defended it).
 *  4. Structure: the gap sits on (within tolerance of) a support zone built
 *     from at least `minZoneTouches` swing points.
 *  5. Momentum: RSI dipped to `rsiPullback` or lower during the last 5 bars
 *     and is turning up on this bar.
 *  6. Room: the next resistance zone above is at least `minRewardRisk` × the
 *     stop distance away; it becomes the target.
 * Stop: below the lower of gap and zone, minus `stopBufferAtr` × ATR.
 */
export function evaluateSmcConfluence(bars: Bar[], p: SmcParams): TradeIdea | null {
  if (bars.length < smcWarmup(p)) return null;
  const i = bars.length - 1;
  const bar = bars[i];
  const closes = bars.map((b) => b.c);
  const a = atr(bars, p.atrPeriod)[i];
  const r = rsi(closes, p.rsiPeriod);
  if (!Number.isFinite(a) || a <= 0 || !Number.isFinite(r[i]) || !Number.isFinite(r[i - 1])) return null;
  const trend = p.trendPeriod > 0 ? ema(closes, p.trendPeriod)[i] : NaN;

  const zones = srZones(swingPivots(bars, p.pivotStrength), a * p.zoneToleranceAtr).filter(
    (z) => z.touches >= p.minZoneTouches,
  );
  const gaps = findFvgs(bars.slice(0, i), a * p.minFvgAtr) // gaps confirmed before this bar
    .filter((g) => !g.filled && g.index >= i - p.fvgLookback);
  const tol = a * p.zoneToleranceAtr;
  const recentRsi = r.slice(Math.max(0, i - 4), i + 1).filter(Number.isFinite);

  const tryLong = (): TradeIdea | null => {
    if (p.direction === "short") return null;
    if (p.trendPeriod > 0 && !(bar.c > trend)) return null;
    if (!(Math.min(...recentRsi) <= p.rsiPullback && r[i] > r[i - 1])) return null;
    const gap = [...gaps]
      .reverse()
      .find((g) => g.kind === "bull" && bar.l <= g.high && bar.c > g.low && bar.c > bar.o && bar.l >= g.low - tol);
    if (!gap) return null;
    const support = zones.find((z) => z.high >= gap.low - tol && z.low <= gap.high + tol && z.mid <= bar.c);
    if (!support) return null;
    const stop = Math.min(gap.low, support.low) - a * p.stopBufferAtr;
    const stopDistance = bar.c - stop;
    if (!(stopDistance > 0)) return null;
    const above = zones.filter((z) => z.low > bar.c + tol).sort((x, y) => x.low - y.low)[0];
    let targetDistance = stopDistance * p.fallbackRewardRisk;
    if (above) {
      targetDistance = above.low - bar.c;
      if (targetDistance < stopDistance * p.minRewardRisk) return null;
    }
    return {
      side: "buy",
      referencePrice: bar.c,
      stopDistance,
      targetDistance,
      barTime: bar.t,
      reason:
        `Bullish FVG ${fmt(gap.low)}–${fmt(gap.high)} retested on support (${support.touches} touches), ` +
        `RSI ${r[i].toFixed(0)} turning up` +
        (p.trendPeriod > 0 ? `, above EMA${p.trendPeriod}` : "") +
        (above ? `; target next resistance ${fmt(above.low)}` : `; no resistance in range, target ${p.fallbackRewardRisk}R`),
    };
  };

  const tryShort = (): TradeIdea | null => {
    if (p.direction === "long") return null;
    if (p.trendPeriod > 0 && !(bar.c < trend)) return null;
    if (!(Math.max(...recentRsi) >= 100 - p.rsiPullback && r[i] < r[i - 1])) return null;
    const gap = [...gaps]
      .reverse()
      .find((g) => g.kind === "bear" && bar.h >= g.low && bar.c < g.high && bar.c < bar.o && bar.h <= g.high + tol);
    if (!gap) return null;
    const resistance = zones.find((z) => z.low <= gap.high + tol && z.high >= gap.low - tol && z.mid >= bar.c);
    if (!resistance) return null;
    const stop = Math.max(gap.high, resistance.high) + a * p.stopBufferAtr;
    const stopDistance = stop - bar.c;
    if (!(stopDistance > 0)) return null;
    const below = zones.filter((z) => z.high < bar.c - tol).sort((x, y) => y.high - x.high)[0];
    let targetDistance = stopDistance * p.fallbackRewardRisk;
    if (below) {
      targetDistance = bar.c - below.high;
      if (targetDistance < stopDistance * p.minRewardRisk) return null;
    }
    return {
      side: "sell",
      referencePrice: bar.c,
      stopDistance,
      targetDistance,
      barTime: bar.t,
      reason:
        `Bearish FVG ${fmt(gap.low)}–${fmt(gap.high)} retested at resistance (${resistance.touches} touches), ` +
        `RSI ${r[i].toFixed(0)} turning down` +
        (p.trendPeriod > 0 ? `, below EMA${p.trendPeriod}` : "") +
        (below ? `; target next support ${fmt(below.high)}` : `; no support in range, target ${p.fallbackRewardRisk}R`),
    };
  };

  return tryLong() ?? tryShort();
}

function fmt(n: number): string {
  return n >= 1000 ? n.toFixed(1) : n >= 10 ? n.toFixed(3) : n.toFixed(5);
}

/** Merges stored params over the defaults, ignoring junk values. */
export function smcParamsFrom(raw: unknown, direction?: string): SmcParams {
  const out: SmcParams = { ...DEFAULT_SMC_PARAMS };
  const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  for (const k of Object.keys(DEFAULT_SMC_PARAMS) as (keyof SmcParams)[]) {
    if (k === "direction") continue;
    const v = Number(obj[k]);
    if (obj[k] !== undefined && obj[k] !== null && Number.isFinite(v)) (out as any)[k] = v;
  }
  const d = direction ?? obj.direction;
  if (d === "long" || d === "short" || d === "both") out.direction = d;
  return out;
}
