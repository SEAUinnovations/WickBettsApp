// Higher-timeframe trend rule (Dec 2026): never trade against the 1H trend.
//
// A 15m "morning star" long on gold went in while the 1H chart was making lower
// highs under a falling 20 EMA that kept rejecting price. A reversal candle on the
// small chart doesn't beat the trend on the big one. So, for every lane:
//
//   downtrend on the HTF =  20 EMA falling (≥ 0.3 ATR over the last 20 bars)
//                         AND the 20 is under the 50 (by ≥ 0.3 ATR)
//                         AND the last close is under the 20 EMA
//                         AND (the swing highs are stepping lower
//                              OR price was rejected at the 20 in the last 8 bars:
//                                 a high reaching the EMA, a close back under it)
//   uptrend is the mirror (rising 20 over the 50, close above, higher lows or bounced off the 20)
//
//   → no longs in an HTF downtrend, no shorts in an HTF uptrend. No exceptions.
//
// HTF = 1H for lanes under 1H (5m, 15m, 30m) and 4H for 1H / 4H lanes. The live bots
// and the backtester use this same function, so every lane is graded (learning
// pipeline) with the rule it trades by. Pure.

import { atr, ema, swingPivots, type Bar, type Side } from "./strategy.js";

export const HTF_TREND = {
  emaPeriod: 20,
  /** The slower average the 20 must be stacked under (down) / over (up)… */
  slowPeriod: 50,
  /** …by at least this many ATR. */
  stackAtr: 0.3,
  /** The 20's slope: now vs this many HTF bars ago… */
  slopeBars: 20,
  /** …must move at least this many ATR (a flat, noisy 20 is no trend). */
  minSlopeAtr: 0.3,
  /** Swing pivots: this many bars each side. */
  pivotStrength: 2,
  /** The latest swing high (low) must be this recent to count as structure. */
  pivotMaxAge: 40,
  /** A rejection at the 20 counts if it happened in the last this many HTF bars. */
  rejectLookback: 8,
  /** A wick "reaches" the EMA within this many ATR of it. */
  touchAtr: 0.15,
  /** HTF bars needed for a read (fewer → no read, no block). */
  minBars: 60,
  /** 1H bars the live bots fetch (240 = 10 days, enough for 60 4H bars). */
  fetch1hBars: 240,
} as const;

const HOUR = 3_600_000;
/** The trend timeframe for a lane's timeframe. */
export const htfMsFor = (tfMs: number): number => (tfMs < HOUR ? HOUR : 4 * HOUR);

export interface HtfTrend {
  dir: "up" | "down" | null;
  ema: number | null;
  lowerHighs: boolean;
  higherLows: boolean;
  /** Bars since price was rejected at (down) / bounced off (up) the 20; null if not in the lookback. */
  rejectedAgo: number | null;
  note: string;
}

const fmt = (x: number) => (Math.abs(x) >= 1000 ? x.toFixed(1) : Math.abs(x) >= 10 ? x.toFixed(2) : x.toPrecision(5));

/** Reads the trend from closed HTF bars (oldest first). */
export function htfTrend(h: Bar[], label = "HTF"): HtfTrend {
  const none = (note: string): HtfTrend => ({ dir: null, ema: null, lowerHighs: false, higherLows: false, rejectedAgo: null, note });
  if (h.length < HTF_TREND.minBars) return none(`${label} trend: not enough bars (${h.length})`);
  const n = h.length;
  const e = ema(h.map((b) => b.c), HTF_TREND.emaPeriod);
  const slow = ema(h.map((b) => b.c), HTF_TREND.slowPeriod)[n - 1]!;
  const a = atr(h, 14)[n - 1] ?? 0;
  const eNow = e[n - 1]!;
  const slope = eNow - e[n - 1 - HTF_TREND.slopeBars]!;
  const last = h[n - 1]!;

  const piv = swingPivots(h, HTF_TREND.pivotStrength);
  const highs = piv.filter((p) => p.kind === "high");
  const lows = piv.filter((p) => p.kind === "low");
  const recent = (ps: typeof piv) => ps.length >= 2 && n - 1 - ps[ps.length - 1]!.index <= HTF_TREND.pivotMaxAge;
  const lowerHighs = recent(highs) && highs[highs.length - 1]!.price < highs[highs.length - 2]!.price;
  const higherLows = recent(lows) && lows[lows.length - 1]!.price > lows[lows.length - 2]!.price;

  const touch = HTF_TREND.touchAtr * a;
  let rejectedDown: number | null = null;
  let bouncedUp: number | null = null;
  for (let k = n - 1; k >= Math.max(0, n - HTF_TREND.rejectLookback); k--) {
    const b = h[k]!;
    if (rejectedDown === null && b.h >= e[k]! - touch && b.c < e[k]!) rejectedDown = n - 1 - k;
    if (bouncedUp === null && b.l <= e[k]! + touch && b.c > e[k]!) bouncedUp = n - 1 - k;
  }

  const minSlope = HTF_TREND.minSlopeAtr * a;
  const stack = HTF_TREND.stackAtr * a;
  const down = slope <= -minSlope && slow - eNow >= stack && last.c < eNow && (lowerHighs || rejectedDown !== null);
  const up = slope >= minSlope && eNow - slow >= stack && last.c > eNow && (higherLows || bouncedUp !== null);
  if (down) {
    const why = [
      lowerHighs ? `lower highs ${fmt(highs[highs.length - 2]!.price)} → ${fmt(highs[highs.length - 1]!.price)}` : null,
      rejectedDown !== null ? `rejected at the 20 ${rejectedDown === 0 ? "on the last bar" : `${rejectedDown} bar${rejectedDown === 1 ? "" : "s"} ago`}` : null,
    ].filter(Boolean);
    return { dir: "down", ema: eNow, lowerHighs, higherLows, rejectedAgo: rejectedDown, note: `${label} downtrend: under a falling 20 EMA (${fmt(eNow)}) below the 50 (${fmt(slow)}), ${why.join(", ")}` };
  }
  if (up) {
    const why = [
      higherLows ? `higher lows ${fmt(lows[lows.length - 2]!.price)} → ${fmt(lows[lows.length - 1]!.price)}` : null,
      bouncedUp !== null ? `held the 20 ${bouncedUp === 0 ? "on the last bar" : `${bouncedUp} bar${bouncedUp === 1 ? "" : "s"} ago`}` : null,
    ].filter(Boolean);
    return { dir: "up", ema: eNow, lowerHighs, higherLows, rejectedAgo: bouncedUp, note: `${label} uptrend: over a rising 20 EMA (${fmt(eNow)}) above the 50 (${fmt(slow)}), ${why.join(", ")}` };
  }
  return { dir: null, ema: eNow, lowerHighs, higherLows, rejectedAgo: null, note: `${label} trend: none (20 EMA ${fmt(eNow)}, ${slope >= 0 ? "rising" : "falling"}, price ${last.c >= eNow ? "over" : "under"} it)` };
}

/** The rule: never against the HTF trend. */
export function htfTrendGate(t: HtfTrend, side: Side): { ok: boolean; reason: string } {
  if (t.dir === "down" && side === "buy") return { ok: false, reason: `No longs against the trend: ${t.note}` };
  if (t.dir === "up" && side === "sell") return { ok: false, reason: `No shorts against the trend: ${t.note}` };
  return { ok: true, reason: t.note };
}

/** Rolls bars up to `ms` buckets, keeping only buckets fully closed by `upTo`. */
export function rollUpClosed(bars: Bar[], ms: number, upTo: number): Bar[] {
  const out: Bar[] = [];
  for (const b of bars) {
    const t = Math.floor(b.t / ms) * ms;
    if (t + ms > upTo) break;
    const cur = out[out.length - 1];
    if (cur && cur.t === t) {
      cur.h = Math.max(cur.h, b.h);
      cur.l = Math.min(cur.l, b.l);
      cur.c = b.c;
      const v = (b as { v?: number }).v;
      if (v !== undefined) (cur as { v?: number }).v = ((cur as { v?: number }).v ?? 0) + v;
    } else {
      const v = (b as { v?: number }).v;
      out.push({ t, o: b.o, h: b.h, l: b.l, c: b.c, ...(v !== undefined ? { v } : {}) } as Bar);
    }
  }
  return out;
}

/**
 * For the backtester: the HTF trend as of any decision time, computed once per HTF
 * bar from the lane's own history (no lookahead: only HTF bars closed by then).
 */
export function htfTrendTimeline(bars: Bar[], tfMs: number): (decisionTime: number) => HtfTrend | null {
  const ms = htfMsFor(tfMs);
  if (ms <= tfMs) return () => null;
  const sorted = [...bars].sort((x, y) => x.t - y.t);
  if (!sorted.length) return () => null;
  const h = rollUpClosed(sorted, ms, sorted[sorted.length - 1]!.t + tfMs);
  const label = ms === HOUR ? "1H" : "4H";
  const reads: Array<HtfTrend | null> = h.map((_, k) => (k + 1 >= HTF_TREND.minBars ? htfTrend(h.slice(Math.max(0, k + 1 - 160), k + 1), label) : null));
  return (decisionTime) => {
    // Last HTF bar closed by the decision time.
    let lo = 0;
    let hi = h.length - 1;
    let k = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (h[mid]!.t + ms <= decisionTime) {
        k = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    return k >= 0 ? reads[k]! : null;
  };
}
