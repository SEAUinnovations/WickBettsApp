// Reads the setup behind a trade opened by hand (Dec 14): what the market looked
// like on the 5m chart when the owner entered, so the bots can learn how the owner
// trades and the most frequent setup can become a lane. Pure; manualSetup.test.ts.

import { keyLevels, readCandlesAt } from "./candles.js";
import { evaluatorForPlaybook, PLAYBOOKS } from "./pipeline.js";
import { aggregate } from "./patterns.js";
import { atr, ema, rsi, type Bar, type Side } from "./strategy.js";

export type Location = "pullback" | "breakout" | "reversal" | "range";
export type Session = "asia" | "london" | "new york" | "late";

export interface SetupRead {
  side: Side;
  /** Trade direction agrees with the 1H trend (EMA20 vs EMA50 on 1H bars). */
  withTrend: boolean | null;
  location: Location;
  /** Entry within 0.3 ATR of a key level (S/R zone, volume profile, 20/50 SMA). */
  atLevel: boolean;
  candle: string | null;
  session: Session;
  rsiZone: "oversold" | "neutral" | "overbought" | null;
  /**
   * Bot playbooks whose signal matched (same side): 5m lanes on any of the last 3 bars
   * before entry (15 min), 15m and 1H lanes on their last 2 closed bars.
   */
  playbooks: Array<{ key: string; stopDistance: number }>;
  /** e.g. "with-trend pullback at a level, london" */
  signature: string;
  atr: number;
}

export function sessionOf(t: number): Session {
  const h = new Date(t).getUTCHours();
  if (h < 7) return "asia";
  if (h < 12) return "london";
  if (h < 17) return "new york";
  return "late";
}

/**
 * bars: 5m bars that had closed when the trade was opened (oldest first, the last one
 * is the bar before entry). 120+ bars needed (the 1H trend uses ~10 days of 5m bars
 * when available, else what there is).
 */
export function readSetup(bars: Bar[], side: Side, symbol: string): SetupRead | null {
  if (bars.length < 120) return null;
  const i = bars.length - 1;
  const a = atr(bars, 14)[i];
  if (!a || !Number.isFinite(a) || a <= 0) return null;
  const closes = bars.map((b) => b.c);
  const e20 = ema(closes, 20);
  const dir = side === "buy" ? 1 : -1;

  const h1 = aggregate(bars, 3_600_000);
  let withTrend: boolean | null = null;
  if (h1.length >= 52) {
    const hc = h1.map((b) => b.c);
    const f = ema(hc, 20).at(-1)!;
    const s = ema(hc, 50).at(-1)!;
    if (Number.isFinite(f) && Number.isFinite(s) && f !== s) withTrend = (f > s ? 1 : -1) === dir;
  }

  const levels = keyLevels(bars, a);
  const price = bars[i]!.c;
  const atLevel = levels.some((l) => Math.abs(l.price - price) <= a * 0.3);

  // Location: breakout past the prior 20-bar extreme, pullback to EMA20 in a trend, reversal at a level against it.
  const prior = bars.slice(i - 21, i - 1);
  const hi = Math.max(...prior.map((b) => b.h));
  const lo = Math.min(...prior.map((b) => b.l));
  const lastTwo = bars.slice(i - 1);
  const brokeOut = dir === 1 ? lastTwo.some((b) => b.c > hi) : lastTwo.some((b) => b.c < lo);
  const touchedEma = bars.slice(i - 5).some((b, k) => {
    const idx = i - 5 + k;
    return dir === 1 ? b.l <= e20[idx]! + a * 0.2 : b.h >= e20[idx]! - a * 0.2;
  });
  let location: Location = "range";
  if (brokeOut) location = "breakout";
  else if (withTrend === true && touchedEma) location = "pullback";
  else if (withTrend === false && atLevel) location = "reversal";

  const reads = readCandlesAt(bars, i, levels).filter((r) => r.bias === dir || r.bias === 0);
  const candle = reads[0]?.name ?? null;

  const r = rsi(closes, 14)[i];
  const rsiZone = r === undefined || !Number.isFinite(r) ? null : r < 30 ? "oversold" : r > 70 ? "overbought" : "neutral";

  const playbooks = matchPlaybooks(bars, side, symbol);

  const session = sessionOf(bars[i]!.t + 300_000);
  const trendWord = withTrend === null ? "" : withTrend ? "with-trend " : "counter-trend ";
  const signature = `${trendWord}${location}${atLevel ? " at a level" : ""}, ${session}`;
  return { side, withTrend, location, atLevel, candle, session, rsiZone, playbooks, signature, atr: a };
}

const TF_OF: Record<string, number> = { "5m": 300_000, "15m": 900_000, "1H": 3_600_000 };
/** How many of a timeframe's latest closed bars a hand entry may follow a signal by. */
const LOOKBACK: Record<string, number> = { "5m": 3, "15m": 2, "1H": 2 };

/**
 * Bot playbooks whose signal fired, on the hand trade's side, shortly before the entry:
 * 5m lanes on the 5m bars, 15m and 1H lanes on 5m bars rolled up (only buckets that
 * had fully closed by the entry). mtf_pattern lanes need their own simulator: skipped.
 */
export function matchPlaybooks(bars: Bar[], side: Side, symbol: string): SetupRead["playbooks"] {
  const out: SetupRead["playbooks"] = [];
  if (!bars.length) return out;
  const entryAt = bars[bars.length - 1]!.t + 300_000;
  const series = new Map<string, Bar[]>();
  for (const [tf, ms] of Object.entries(TF_OF)) {
    if (ms === 300_000) series.set(tf, bars);
    else series.set(tf, aggregate(bars, ms).filter((b) => b.t + ms <= entryAt));
  }
  for (const pb of PLAYBOOKS) {
    if (pb.type === "mtf_pattern" || !(pb.timeframe in TF_OF)) continue;
    const tfBars = series.get(pb.timeframe)!;
    const ev = evaluatorForPlaybook(pb, symbol);
    if (tfBars.length < ev.warmup) continue;
    const last = tfBars.length - 1;
    for (let k = 0; k < LOOKBACK[pb.timeframe]!; k++) {
      const end = last - k;
      if (end < 0) break;
      const idea = ev.evaluate(tfBars.slice(Math.max(0, end + 1 - ev.window), end + 1));
      if (idea && idea.side === side && idea.stopDistance > 0) {
        out.push({ key: pb.key, stopDistance: idea.stopDistance });
        break;
      }
    }
  }
  return out;
}

export interface HandTrade {
  symbol: string;
  side: Side;
  entry: number;
  exit: number;
  openedAt: number;
  closedAt: number | null;
  pnl: number;
  setup: SetupRead;
}

export interface SetupSummary {
  signature: string;
  count: number;
  wins: number;
  winRate: number;
  /** Average result in ATRs (exit − entry, in the trade's direction, ÷ ATR at entry). */
  avgAtr: number;
  pnl: number;
  symbols: Array<[string, number]>;
  sides: { buy: number; sell: number };
  candles: Array<[string, number]>;
  playbooks: Array<[string, number]>;
}

const top = (m: Map<string, number>, n = 3) => [...m].sort((x, y) => y[1] - x[1]).slice(0, n);

/** Setups ranked by how often the owner trades them. */
export function summarizeSetups(trades: HandTrade[]): SetupSummary[] {
  const groups = new Map<string, HandTrade[]>();
  for (const t of trades) (groups.get(t.setup.signature) ?? groups.set(t.setup.signature, []).get(t.setup.signature)!).push(t);
  const out: SetupSummary[] = [];
  for (const [signature, ts] of groups) {
    const sym = new Map<string, number>();
    const cdl = new Map<string, number>();
    const pbs = new Map<string, number>();
    let atrSum = 0;
    for (const t of ts) {
      sym.set(t.symbol, (sym.get(t.symbol) ?? 0) + 1);
      if (t.setup.candle) cdl.set(t.setup.candle, (cdl.get(t.setup.candle) ?? 0) + 1);
      for (const p of t.setup.playbooks) pbs.set(p.key, (pbs.get(p.key) ?? 0) + 1);
      atrSum += ((t.exit - t.entry) * (t.side === "buy" ? 1 : -1)) / t.setup.atr;
    }
    const wins = ts.filter((t) => t.pnl > 0).length;
    out.push({
      signature,
      count: ts.length,
      wins,
      winRate: Number((wins / ts.length).toFixed(3)),
      avgAtr: Number((atrSum / ts.length).toFixed(3)),
      pnl: Number(ts.reduce((x, t) => x + t.pnl, 0).toFixed(2)),
      symbols: top(sym),
      sides: { buy: ts.filter((t) => t.side === "buy").length, sell: ts.filter((t) => t.side === "sell").length },
      candles: top(cdl),
      playbooks: top(pbs),
    });
  }
  return out.sort((x, y) => y.count - x.count || y.pnl - x.pnl);
}

/**
 * Hand trades as evidence for the bot lanes whose signal matched them, in R of that
 * lane's own stop: "playbook|symbol" → results. Pooled into lane grading (training).
 */
export function laneEvidence(trades: HandTrade[]): Map<string, Array<{ pnl: number; r: number }>> {
  const m = new Map<string, Array<{ pnl: number; r: number }>>();
  for (const t of trades) {
    const dir = t.side === "buy" ? 1 : -1;
    for (const p of t.setup.playbooks) {
      const k = `${p.key}|${t.symbol}`;
      const r = Math.max(-3, Math.min(5, ((t.exit - t.entry) * dir) / p.stopDistance));
      (m.get(k) ?? m.set(k, []).get(k)!).push({ pnl: t.pnl, r: Number(r.toFixed(3)) });
    }
  }
  return m;
}
