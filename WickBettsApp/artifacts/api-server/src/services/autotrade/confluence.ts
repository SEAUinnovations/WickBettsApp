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

export const CONFLUENCES = ["sma", "volume", "flow", "profile", "rvol", "session", "candles", "pa", "edge", "gap"] as const;
export type ConfluenceKey = (typeof CONFLUENCES)[number];
export type Tags = Partial<Record<ConfluenceKey, boolean | null>>;

export const CONFLUENCE_LABEL: Record<ConfluenceKey, string> = {
  sma: "20/50/100 SMA stack (15m–1D)",
  volume: "Volume overall",
  flow: "Order flow (delta)",
  profile: "Fixed-range volume profile",
  rvol: "Relative volume",
  session: "NY / London / Asia session",
  candles: "Candlestick pattern at a key level",
  pa: "Price action (candle, structure, trend, room)",
  edge: "Setup edge (price action + order flow + volume)",
  gap: "Toward an open NY opening gap (fill)",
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

// ── Mixed: combinations of confluences (Dec 2026) ──────────────────────────
//
// A lane plus one, two or three confluences that all agree can be a better
// strategy than the lane alone. For each lane the backtest tries every such
// combination, but only trusts one that:
//   - is picked on the first 70% of the lane's trades (in time order),
//   - beats the lane's baseline there by ≥ 0.15R a trade and makes ≥ +0.10R itself,
//   - beats each of its own confluences alone (the combination must add something),
//   - and then still beats the baseline and makes money on the last 30%, which it
//     never saw (so a combo that only fit the past by luck is thrown out).
// The lane is then graded, and trades, as the mixed strategy: entries only when
// every confluence in the mix agrees.

export const MIX = {
  maxSize: 3,
  trainFrac: 0.7,
  minTrades: 20,
  minTrain: 14,
  minTest: 6,
  minLiftR: 0.15,
  minAvgR: 0.1,
  /** A pair / triple must beat its best member alone by this much (R a trade). */
  minAddR: 0.05,
  /** Shrinks small samples toward zero when ranking combos. */
  shrink: 10,
} as const;

export const CONFLUENCE_SHORT: Record<ConfluenceKey, string> = {
  sma: "SMA stack",
  volume: "Volume",
  flow: "Order flow",
  profile: "Volume profile",
  rvol: "Relative volume",
  session: "NY / London / Asia session",
  candles: "Candle at a level",
  pa: "Price action",
  edge: "Setup edge",
  gap: "Gap fill",
};

export interface MixStat {
  keys: ConfluenceKey[];
  /** All trades where every key agreed. */
  n: number;
  winRate: number;
  avgR: number;
  /** The lane without the mix, same trades. */
  baseAvgR: number;
  /** The held-out last 30%: the mix vs the lane. */
  test: { n: number; avgR: number; baseAvgR: number };
}

const avg = (xs: Array<{ r: number }>) => (xs.length ? xs.reduce((a, t) => a + t.r, 0) / xs.length : 0);
const allAgree = (t: { tags?: Tags }, keys: readonly ConfluenceKey[]) => keys.every((k) => t.tags?.[k] === true);

function combos(size: number): ConfluenceKey[][] {
  const out: ConfluenceKey[][] = [];
  const rec = (start: number, cur: ConfluenceKey[]) => {
    if (cur.length === size) return void out.push([...cur]);
    for (let i = start; i < CONFLUENCES.length; i++) rec(i + 1, [...cur, CONFLUENCES[i]!]);
  };
  rec(0, []);
  return out;
}
const ALL_COMBOS = [1, 2, 3].flatMap(combos);

/** The best proven confluence mix for a lane's backtest trades, or null. Pure. */
export function bestMix(trades: Array<{ t: number; r: number; tags?: Tags }>): MixStat | null {
  if (!trades.some((t) => t.tags)) return null;
  const sorted = [...trades].sort((a, b) => a.t - b.t);
  const cut = Math.floor(sorted.length * MIX.trainFrac);
  const train = sorted.slice(0, cut);
  const test = sorted.slice(cut);
  const baseTrain = avg(train);
  const single = new Map<ConfluenceKey, number>(CONFLUENCES.map((k) => [k, avg(train.filter((t) => t.tags?.[k] === true))]));

  let best: { keys: ConfluenceKey[]; score: number } | null = null;
  for (const keys of ALL_COMBOS) {
    const tr = train.filter((t) => allAgree(t, keys));
    if (tr.length < MIX.minTrain) continue;
    const a = avg(tr);
    if (a < MIX.minAvgR || a - baseTrain < MIX.minLiftR) continue;
    if (keys.length > 1 && a < Math.max(...keys.map((k) => single.get(k)!)) + MIX.minAddR) continue;
    const score = (a * tr.length) / (tr.length + MIX.shrink);
    if (!best || score > best.score) best = { keys, score };
  }
  if (!best) return null;

  const te = test.filter((t) => allAgree(t, best!.keys));
  const baseTest = avg(test);
  if (te.length < MIX.minTest || avg(te) <= 0 || avg(te) <= baseTest) return null;
  const all = sorted.filter((t) => allAgree(t, best!.keys));
  if (all.length < MIX.minTrades) return null;
  return {
    keys: best.keys,
    n: all.length,
    winRate: Number((all.filter((t) => t.r > 0).length / all.length).toFixed(3)),
    avgR: Number(avg(all).toFixed(3)),
    baseAvgR: Number(avg(sorted).toFixed(3)),
    test: { n: te.length, avgR: Number(avg(te).toFixed(3)), baseAvgR: Number(baseTest.toFixed(3)) },
  };
}

/** Live: a mixed lane only enters when every confluence in its mix agrees. */
export function mixGate(mix: MixStat | null | undefined, live: Tags): { ok: boolean; reason: string } {
  if (!mix) return { ok: true, reason: "" };
  const missing = mix.keys.filter((k) => live[k] !== true);
  if (missing.length) return { ok: false, reason: `Mixed lane waits for ${missing.map((k) => CONFLUENCE_SHORT[k]).join(" + ")} (its mix made ${mix.avgR >= 0 ? "+" : ""}${mix.avgR.toFixed(2)}R a trade vs ${mix.baseAvgR >= 0 ? "+" : ""}${mix.baseAvgR.toFixed(2)}R without)` };
  return { ok: true, reason: `mix agrees: ${mix.keys.map((k) => CONFLUENCE_SHORT[k]).join(" + ")}` };
}
