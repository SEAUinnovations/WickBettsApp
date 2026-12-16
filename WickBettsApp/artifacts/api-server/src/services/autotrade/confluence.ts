// Which confluences have earned the right to block a trade?
//
// Every backtested trade is tagged with what each confluence said at the
// moment of entry (agreed / disagreed / no read). Per lane, a confluence is
// PROVEN when trades it agreed with did clearly better than trades it
// disagreed with, on enough of both. Live, a proven confluence is required
// (it blocks when it disagrees); an unproven one is shown on the order but
// never blocks. Gates that never showed an edge stop costing trades.
//
// Pure: no I/O. Tested in confluence.test.ts.

import type { Bar, Side } from "./strategy.js";
import { maConfluence, maSeries, maStateAt, smaGate, SMA_TFS, SMA_TF_MS, type MaSeries, type SmaTf } from "./sma.js";
import { volumeConfluence, type VBar } from "./volume.js";
import { activeSession } from "./sessions.js";

export const CONFLUENCES = ["sma", "volume", "flow", "profile", "rvol", "session", "candles", "pa", "edge"] as const;
export type ConfluenceKey = (typeof CONFLUENCES)[number];
export type Tags = Partial<Record<ConfluenceKey, boolean | null>>;

export const CONFLUENCE_LABEL: Record<ConfluenceKey, string> = {
  sma: "20/50/100 SMA stack (15m–1D)",
  volume: "Volume overall",
  flow: "Order flow (delta)",
  profile: "Fixed-range volume profile",
  rvol: "Relative volume",
  session: "NY / Asia session",
  candles: "Candlestick pattern at a key level",
  pa: "Price action (candle, structure, trend, room)",
  edge: "Setup edge (price action + order flow + volume)",
};

export const PROOF = {
  /** Trades needed on each side of the split. */
  minWith: 12,
  minAgainst: 6,
  /** Agreeing trades must beat disagreeing ones by this much per trade (R)… */
  minEdgeR: 0.15,
  /** …and make money on their own. */
  minWithAvgR: 0.02,
} as const;

export interface ConfluenceStat {
  with: { n: number; winRate: number; avgR: number };
  against: { n: number; winRate: number; avgR: number };
  /** Agreeing minus disagreeing, R per trade. */
  edgeR: number;
  proven: boolean;
}

function side(trades: Array<{ r: number }>): { n: number; winRate: number; avgR: number } {
  const n = trades.length;
  return { n, winRate: n ? trades.filter((t) => t.r > 0).length / n : 0, avgR: n ? trades.reduce((a, t) => a + t.r, 0) / n : 0 };
}

/** Per-confluence split of a lane's backtest trades. */
export function confluenceStats(trades: Array<{ r: number; tags?: Tags }>): Partial<Record<ConfluenceKey, ConfluenceStat>> {
  const out: Partial<Record<ConfluenceKey, ConfluenceStat>> = {};
  for (const k of CONFLUENCES) {
    const yes = trades.filter((t) => t.tags?.[k] === true);
    const no = trades.filter((t) => t.tags?.[k] === false);
    if (!yes.length && !no.length) continue;
    const w = side(yes);
    const a = side(no);
    const edgeR = w.avgR - a.avgR;
    out[k] = {
      with: round(w),
      against: round(a),
      edgeR: Number(edgeR.toFixed(3)),
      proven: w.n >= PROOF.minWith && a.n >= PROOF.minAgainst && edgeR >= PROOF.minEdgeR && w.avgR >= PROOF.minWithAvgR,
    };
  }
  return out;
}

function round(s: { n: number; winRate: number; avgR: number }) {
  return { n: s.n, winRate: Number(s.winRate.toFixed(3)), avgR: Number(s.avgR.toFixed(3)) };
}

/** Live decision: blocks only on a proven confluence that disagrees. */
export function confluenceGate(
  stats: Partial<Record<ConfluenceKey, ConfluenceStat>> | null | undefined,
  live: Tags,
  opts: { minEdgeR?: number; alwaysRequire?: ConfluenceKey[] } = {},
): { ok: true; note: string } | { ok: false; reason: string } {
  for (const k of opts.alwaysRequire ?? []) {
    if (live[k] === false) return { ok: false, reason: `${CONFLUENCE_LABEL[k]} is against this trade (required on this risk setting)` };
  }
  const minEdge = opts.minEdgeR ?? PROOF.minEdgeR;
  const proven = CONFLUENCES.filter((k) => {
    const c = stats?.[k];
    return !!c && c.with.n >= PROOF.minWith && c.against.n >= PROOF.minAgainst && c.edgeR >= minEdge && c.with.avgR >= PROOF.minWithAvgR;
  });
  const against = proven.filter((k) => live[k] === false);
  if (against.length) {
    const k = against[0]!;
    const s = stats![k]!;
    return {
      ok: false,
      reason: `${CONFLUENCE_LABEL[k]} is against this trade, and on this lane's backtest that cost ${s.edgeR.toFixed(2)}R per trade (${Math.round(s.with.winRate * 100)}% wins with it vs ${Math.round(s.against.winRate * 100)}% against, ${s.with.n}/${s.against.n} trades)`,
    };
  }
  const backed = proven.filter((k) => live[k] === true).map((k) => CONFLUENCE_LABEL[k]);
  return { ok: true, note: proven.length ? `proven confluences: ${backed.length ? backed.join(", ") + " agree" : "none disagree"}` : "no confluence has proven an edge on this lane yet, so none block" };
}

// ── Tagging (same reads in the backtest and live) ──────────────────────────

/** Volume-family tags from the bars up to the decision. */
export function volumeTags(bars: VBar[], s: Side): Tags {
  const v = volumeConfluence(bars, s);
  if (v.score === null) return { volume: null, flow: null, profile: null, rvol: null };
  return {
    volume: v.score > 0 ? true : v.score < 0 ? false : null,
    flow: v.cvdSlope === null ? null : v.parts.flow > 0 ? true : v.parts.flow < 0 ? false : null,
    profile: v.profile === null ? null : v.parts.profile > 0 ? true : v.parts.profile < 0 ? false : null,
    rvol: v.rvol === null ? null : v.parts.rvol > 0 ? true : v.parts.rvol < 0 ? false : null,
  };
}

/** SMA stack tag from series already built (null while warming up). */
export function smaTag(series: MaSeries[], at: number, s: Side): boolean | null {
  const conf = maConfluence(series.map((x) => maStateAt(x, at)));
  // Too little history to read the stack: no tag rather than a guess.
  if (conf.coverage < 0.3) return null;
  return smaGate(conf, s).ok;
}

/** Builds SMA series on every SMA timeframe at or above the lane's, from its bars. */
export function smaSeriesFrom(bars: Bar[], laneTfMs: number): MaSeries[] {
  const out: MaSeries[] = [];
  for (const tf of SMA_TFS as readonly SmaTf[]) {
    const ms = SMA_TF_MS[tf];
    if (ms < laneTfMs) continue;
    out.push(maSeries(tf, ms === laneTfMs ? bars : aggregateBars(bars, ms)));
  }
  return out;
}

function aggregateBars(bars: Bar[], ms: number): Bar[] {
  const out: Bar[] = [];
  for (const b of bars) {
    const t = Math.floor(b.t / ms) * ms;
    const last = out[out.length - 1];
    if (last && last.t === t) {
      last.h = Math.max(last.h, b.h);
      last.l = Math.min(last.l, b.l);
      last.c = b.c;
      (last as VBar).v = ((last as VBar).v ?? 0) + ((b as VBar).v ?? 0);
    } else out.push({ ...b, t });
  }
  return out;
}

export function sessionTag(t: number): boolean {
  return activeSession(new Date(t)) !== null;
}
