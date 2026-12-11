// Price action + volume: what an options entry stands on. Pure (flow.test.ts).
//
// Greeks are a snapshot that swings with momentum (delta and IV jump when the
// stock runs), so they inform but never decide an entry. What decides is the
// underlying's own tape on the signal candle:
//   volume  the candle traded at least FLOW.minRvol × what that same 5-minute
//           slot traded on average over the prior sessions (so the opening
//           rush is compared with other openings, not with lunch);
//   close   the candle closed in the outer part of its range in the trade's
//           direction (buyers / sellers held it into the close, no long wick).
// A ticker with no volume data (the SPX index) is judged on the close alone.

export interface FlowBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v?: number;
}

export const FLOW = {
  /** Signal candle volume vs. the same slot's average on prior sessions. */
  minRvol: Number(process.env.OPTIONS_MIN_RVOL) > 0 ? Number(process.env.OPTIONS_MIN_RVOL) : 1.2,
  /** Prior sessions averaged for the slot. */
  lookbackDays: 10,
  /** Close position in the candle's range: ≥ this for a call (≤ 1 − this for a put). */
  minClosePos: 0.6,
} as const;

const DAY = 86_400_000;
const nyKey = (t: number) => new Date(t).toLocaleString("en-US", { timeZone: "America/New_York", hour12: false, hour: "2-digit", minute: "2-digit" });
const nyDay = (t: number) => new Date(t).toLocaleDateString("en-CA", { timeZone: "America/New_York" });

/**
 * Relative volume of `bar` against the same New York 5-minute slot on up to
 * FLOW.lookbackDays prior sessions in `history` (oldest first). Null when
 * there's no volume to compare (no data, or an index).
 */
export function slotRvol(history: FlowBar[], bar: FlowBar): number | null {
  if (!(bar.v && bar.v > 0)) return null;
  const slot = nyKey(bar.t);
  const today = nyDay(bar.t);
  const vols: number[] = [];
  for (let i = history.length - 1; i >= 0 && vols.length < FLOW.lookbackDays; i--) {
    const b = history[i]!;
    if (b.t >= bar.t - 3600_000 && nyDay(b.t) === today) continue;
    if (bar.t - b.t > (FLOW.lookbackDays + 6) * DAY) break;
    if (nyDay(b.t) !== today && nyKey(b.t) === slot && b.v && b.v > 0) vols.push(b.v);
  }
  if (vols.length < 3) return null;
  const avg = vols.reduce((a, v) => a + v, 0) / vols.length;
  return avg > 0 ? bar.v / avg : null;
}

/** Where the close sits in the candle's range: 0 = at the low, 1 = at the high. */
export function closePos(bar: FlowBar): number {
  const r = bar.h - bar.l;
  return r > 0 ? (bar.c - bar.l) / r : 0.5;
}

export interface FlowRead {
  ok: boolean;
  rvol: number | null;
  closePos: number;
  reason: string;
}

/**
 * Order flow over the last `n` candles: volume-weighted close position,
 * −1 (every candle closed at its low: sellers in control) … +1 (at the high:
 * buyers). Without volume, plain average. Null with no bars.
 */
export function orderFlowBias(bars: FlowBar[], n = 6): number | null {
  const b = bars.slice(-n);
  if (!b.length) return null;
  let w = 0;
  let sum = 0;
  for (const x of b) {
    const v = x.v && x.v > 0 ? x.v : 1;
    sum += v * (2 * closePos(x) - 1);
    w += v;
  }
  return w > 0 ? sum / w : null;
}

/** The tape evidence for the probability model (targetProb.ts) at a signal candle. */
export function tapeEvidence(history: FlowBar[], bar: FlowBar): { flow: number | null; close: number; rvol: number | null } {
  const upto = history.filter((b) => b.t <= bar.t);
  return { flow: orderFlowBias(upto.length ? upto : [bar]), close: 2 * closePos(bar) - 1, rvol: slotRvol(history, bar) };
}

/** Does the tape on the signal candle back a trade this way? */
export function flowConfirms(history: FlowBar[], bar: FlowBar, side: "call" | "put"): FlowRead {
  const rv = slotRvol(history, bar);
  const cp = closePos(bar);
  const strong = side === "call" ? cp >= FLOW.minClosePos : cp <= 1 - FLOW.minClosePos;
  const volOk = rv === null || rv >= FLOW.minRvol;
  const parts = [`volume ${rv === null ? "n/a" : `${rv.toFixed(1)}× the slot's usual`}`, `closed ${Math.round(cp * 100)}% up its range`];
  const fail = !volOk ? `volume only ${rv!.toFixed(1)}× the usual for this time of day (needs ${FLOW.minRvol}×)` : !strong ? `the candle closed ${Math.round(cp * 100)}% up its range: no ${side === "call" ? "buyers" : "sellers"} holding it` : null;
  return { ok: !fail, rvol: rv, closePos: cp, reason: fail ? `price action/volume: ${fail}` : `price action/volume ok: ${parts.join(", ")}` };
}
