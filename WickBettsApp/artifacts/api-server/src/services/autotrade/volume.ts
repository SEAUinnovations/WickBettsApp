// Volume confluence for entries: relative volume, a fixed-range volume
// profile (POC / value area) and an order-flow proxy (cumulative delta).
//
// TradeLocker CFDs report tick volume per bar, not exchange volume and not
// a tape, so true order flow (bid/ask prints, footprint) isn't available.
// Delta is estimated per bar from where it closes in its range:
//   delta ≈ v × ((c − l) − (h − c)) / (h − l)
// which is the standard close-location proxy. Good for direction of
// pressure, not for absorption at a single price.

import type { Bar, Side } from "./strategy.js";

export type VBar = Bar & { v?: number };

export interface VolumeProfile {
  poc: number;
  vah: number;
  val: number;
  /** Price-level volume, low to high. */
  bins: { price: number; v: number }[];
}

export interface VolumeRead {
  /** -1..+1 for the trade's side; null when the bars carry no volume. */
  score: number | null;
  rvol: number | null;
  profile: VolumeProfile | null;
  cvdSlope: number | null;
  parts: { rvol: number; profile: number; flow: number };
  note: string;
}

export const VOLUME_RULES = {
  rvolLookback: 20,
  /** Signal bar volume vs its 20-bar average needed to count as confirmation. */
  rvolConfirm: 1.2,
  /** Below this the move is on thin volume (counts against). */
  rvolThin: 0.7,
  profileBars: 120,
  profileBins: 40,
  valueArea: 0.7,
  flowBars: 20,
  /** Block only when every read is against the trade. */
  blockAtOrBelow: -0.67,
} as const;

const hasVolume = (bars: VBar[]) => bars.length > 0 && bars.filter((b) => (b.v ?? 0) > 0).length >= bars.length * 0.8;

/** Fixed-range volume profile: each bar's volume spread evenly over its high–low range. */
export function volumeProfile(bars: VBar[], bins: number = VOLUME_RULES.profileBins, valueArea: number = VOLUME_RULES.valueArea): VolumeProfile | null {
  if (!bars.length || !hasVolume(bars)) return null;
  const lo = Math.min(...bars.map((b) => b.l));
  const hi = Math.max(...bars.map((b) => b.h));
  if (!(hi > lo)) return null;
  const step = (hi - lo) / bins;
  const vol = new Array<number>(bins).fill(0);
  for (const b of bars) {
    const v = b.v ?? 0;
    if (v <= 0) continue;
    const a = Math.max(0, Math.min(bins - 1, Math.floor((b.l - lo) / step)));
    const z = Math.max(0, Math.min(bins - 1, Math.floor((b.h - lo) / step)));
    const per = v / (z - a + 1);
    for (let i = a; i <= z; i++) vol[i] += per;
  }
  let pocI = 0;
  for (let i = 1; i < bins; i++) if (vol[i] > vol[pocI]) pocI = i;
  // Value area: grow from the POC toward the larger neighbour until it holds 70%.
  const total = vol.reduce((x, y) => x + y, 0);
  let a = pocI;
  let z = pocI;
  let inside = vol[pocI];
  while (inside < total * valueArea && (a > 0 || z < bins - 1)) {
    const down = a > 0 ? vol[a - 1] : -1;
    const up = z < bins - 1 ? vol[z + 1] : -1;
    if (up >= down) inside += vol[++z];
    else inside += vol[--a];
  }
  const mid = (i: number) => lo + (i + 0.5) * step;
  return { poc: mid(pocI), val: lo + a * step, vah: lo + (z + 1) * step, bins: vol.map((v, i) => ({ price: mid(i), v })) };
}

/** Close-location delta per bar. */
export function barDelta(b: VBar): number {
  const v = b.v ?? 0;
  const range = b.h - b.l;
  if (v <= 0 || !(range > 0)) return 0;
  return (v * (b.c - b.l - (b.h - b.c))) / range;
}

/** Slope of cumulative delta over the last n bars, normalised by their total volume (-1..1). */
export function cvdSlope(bars: VBar[], n = VOLUME_RULES.flowBars): number | null {
  const w = bars.slice(-n);
  if (w.length < 5 || !hasVolume(w)) return null;
  const tot = w.reduce((x, b) => x + (b.v ?? 0), 0);
  if (!(tot > 0)) return null;
  return w.reduce((x, b) => x + barDelta(b), 0) / tot;
}

export function relativeVolume(bars: VBar[], lookback = VOLUME_RULES.rvolLookback): number | null {
  if (bars.length < lookback + 1) return null;
  const last = bars[bars.length - 1];
  const prev = bars.slice(-lookback - 1, -1);
  if (!hasVolume(prev) || !(last.v && last.v > 0)) return null;
  const avg = prev.reduce((x, b) => x + (b.v ?? 0), 0) / prev.length;
  return avg > 0 ? last.v / avg : null;
}

/** Volume read for a trade on the latest closed bar. */
export function volumeConfluence(bars: VBar[], side: Side): VolumeRead {
  const dir = side === "buy" ? 1 : -1;
  const rv = relativeVolume(bars);
  const prof = volumeProfile(bars.slice(-VOLUME_RULES.profileBars));
  const flow = cvdSlope(bars);
  const price = bars[bars.length - 1]?.c ?? 0;
  const parts = { rvol: 0, profile: 0, flow: 0 };
  const notes: string[] = [];

  if (rv !== null) {
    // Heavy volume counts for the trade only on a bar that moved its way;
    // heavy volume against it is the other side showing up.
    const last = bars[bars.length - 1];
    const barDir = Math.sign(last.c - last.o) * dir;
    parts.rvol = rv >= VOLUME_RULES.rvolConfirm ? (barDir > 0 ? 1 : barDir < 0 ? -1 : 0) : rv < VOLUME_RULES.rvolThin ? -1 : 0;
    notes.push(`RVOL ${rv.toFixed(2)}x${parts.rvol > 0 ? " confirms" : parts.rvol < 0 ? (rv < VOLUME_RULES.rvolThin ? " thin" : " against") : ""}`);
  }
  if (prof) {
    // Acceptance on the trade's side of the POC; inside the value area is neutral-ish.
    const above = price > prof.vah ? 1 : price < prof.val ? -1 : price > prof.poc ? 0.5 : price < prof.poc ? -0.5 : 0;
    parts.profile = Math.sign(above * dir) * (Math.abs(above) >= 1 ? 1 : 0.5);
    const where = price > prof.vah ? "above value" : price < prof.val ? "below value" : price > prof.poc ? "above POC" : "below POC";
    notes.push(`FRVP ${where} (POC ${round(prof.poc)}, VA ${round(prof.val)}–${round(prof.vah)})`);
  }
  if (flow !== null) {
    parts.flow = flow * dir > 0.08 ? 1 : flow * dir < -0.08 ? -1 : 0;
    notes.push(`delta ${flow >= 0 ? "+" : ""}${(flow * 100).toFixed(0)}% ${flow > 0.08 ? "buyers" : flow < -0.08 ? "sellers" : "balanced"}`);
  }
  const used = [rv !== null, prof !== null, flow !== null].filter(Boolean).length;
  const score = used ? (parts.rvol + parts.profile + parts.flow) / used : null;
  return {
    score,
    rvol: rv,
    profile: prof,
    cvdSlope: flow,
    parts,
    note: score === null ? "no volume data on these bars" : `volume ${score >= 0 ? "+" : ""}${score.toFixed(2)}: ${notes.join(", ")}`,
  };
}

export function volumeBlocks(read: VolumeRead): string | null {
  if (read.score === null) return null;
  return read.score <= VOLUME_RULES.blockAtOrBelow ? `Volume is against this trade (${read.note})` : null;
}

function round(n: number): string {
  return Number(n.toPrecision(6)).toString();
}
