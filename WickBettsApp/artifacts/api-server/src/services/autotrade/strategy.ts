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
