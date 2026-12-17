// The live decision board (owner, Dec 16): what each bot is reading on every chart and how far
// each strategy got toward a trade on its latest pass, for the app to show in real time.
//
//   Chart reads   per market and timeframe (5m, 15m, 1H, 4H): trend (EMA20 vs EMA50 and
//                 price), the newest in-context candle read (patterns, long-wick rejections,
//                 liquidity grabs) and the nearest key level (S/R, profiles, SMAs).
//   Lane steps    per strategy lane: scan → setup → checks → trade. The step it reached on the
//                 latest pass and why it stopped (the block reason), or the order it placed.
//
// In memory only (it's a live view); filled by the runner as it works. Pure helpers tested in
// decisionBoard.test.ts.

import { keyLevels, readCandlesAt } from "./candles.js";
import { aggregate } from "./patterns.js";
import { atr, ema, type Bar } from "./strategy.js";

export type ChartTf = "5m" | "15m" | "1H" | "4H";
export interface ChartRead {
  at: number;
  trend: "up" | "down" | "flat";
  /** EMA20 vs EMA50 gap in ATR (+ up). */
  strength: number;
  candle: { name: string; bias: 1 | -1 | 0; why: string } | null;
  level: { label: string; price: number; atr: number } | null;
  close: number;
}

export type LaneStep = "scan" | "setup" | "checks" | "blocked" | "asking" | "placed";
export interface LaneDecision {
  at: number;
  step: LaneStep;
  side: "buy" | "sell" | null;
  message: string;
}

const reads = new Map<string, ChartRead>(); // `${account}|${symbol}|${tf}`
const decisions = new Map<string, LaneDecision>(); // lane id
const memo = new Map<string, number>(); // last bar read per key

/** Trend, candle and level for one chart, from its closed bars. Pure. */
export function readChart(bars: Bar[]): Omit<ChartRead, "at"> | null {
  const n = bars.length;
  if (n < 60) return null;
  const closes = bars.map((b) => b.c);
  const f = ema(closes, 20).at(-1)!;
  const s = ema(closes, 50).at(-1)!;
  const a = atr(bars, 14).at(-1);
  if (!a || !Number.isFinite(a) || !Number.isFinite(f) || !Number.isFinite(s)) return null;
  const last = bars[n - 1]!;
  const strength = (f - s) / a;
  const trend = strength > 0.15 && last.c > s ? "up" : strength < -0.15 && last.c < s ? "down" : "flat";
  const lv = keyLevels(bars, a);
  let candle: ChartRead["candle"] = null;
  for (let i = n - 1; i >= n - 3 && !candle; i--) {
    const r = readCandlesAt(bars, i, lv).find((x) => x.inContext);
    if (r) candle = { name: r.name, bias: r.bias, why: r.why };
  }
  const near = lv.reduce<{ label: string; price: number; atr: number } | null>((m, l) => {
    const d = Math.abs(l.price - last.c) / a;
    return !m || d < m.atr ? { label: l.label, price: Number(l.price.toPrecision(6)), atr: Number(d.toFixed(2)) } : m;
  }, null);
  return { trend, strength: Number(strength.toFixed(2)), candle, level: near, close: last.c };
}

/** Records a chart read (once per new bar per chart). */
export function noteChart(accountId: string, symbol: string, tf: ChartTf, bars: Bar[], now: number): void {
  const key = `${accountId}|${symbol}|${tf}`;
  const newest = bars[bars.length - 1]?.t ?? 0;
  if (memo.get(key) === newest && reads.has(key)) return;
  memo.set(key, newest);
  const r = readChart(bars);
  if (r) reads.set(key, { ...r, at: now });
}

/** 1H bars → the 4H chart read too (from the market's hourly series). */
export function noteHigherCharts(accountId: string, symbol: string, hourly: Bar[], now: number): void {
  if (hourly.length >= 60) noteChart(accountId, symbol, "1H", hourly, now);
  const h4 = aggregate(hourly, 4 * 3_600_000);
  if (h4.length >= 60) noteChart(accountId, symbol, "4H", h4, now);
}

/** A lane's latest pass with no setup. Doesn't overwrite a fresher decision on the same bar. */
export function noteScan(laneId: string, now: number, note: string): void {
  const d = decisions.get(laneId);
  if (d && d.step !== "scan" && now - d.at < 5 * 60_000) return;
  decisions.set(laneId, { at: now, step: "scan", side: null, message: note });
}

/** Maps an event the runner logs for a lane to its decision step. Pure. */
export function stepOf(kind: string): LaneStep | null {
  if (kind === "signal") return "setup";
  if (kind === "risk_block" || kind === "suggestion") return "blocked";
  if (kind === "approval_requested" || kind === "approval") return "asking";
  if (kind === "order_placed") return "placed";
  return null;
}

export function noteEvent(e: { strategyId?: string | null; kind: string; side?: string | null; message: string }, now = Date.now()): void {
  if (!e.strategyId) return;
  // Approvals are logged as a suggestion "Waiting for your approval".
  const step = e.kind === "suggestion" && /approval/i.test(e.message) ? "asking" : stepOf(e.kind);
  if (!step) return;
  const side = e.side === "buy" || e.side === "sell" ? e.side : decisions.get(e.strategyId)?.side ?? null;
  decisions.set(e.strategyId, { at: now, step, side, message: e.message.slice(0, 220) });
}

/** Which check stopped a blocked setup, for the board's label. Pure. */
export function blockedBy(message: string): string {
  const m = message.toLowerCase();
  if (/1h trend|trend/.test(m)) return "trend";
  if (/confluence|mix/.test(m)) return "confluence";
  if (/edge|ev |expected value|probab/.test(m)) return "edge";
  if (/context|news|calendar|vision|analyst/.test(m)) return "context";
  if (/spread/.test(m)) return "spread";
  if (/stale/.test(m)) return "timing";
  if (/session|loss|risk|cash|margin|halt|open|limit|desk/.test(m)) return "risk";
  return "check";
}

export function boardFor(accountId: string, lanes: Array<{ id: string; symbol: string }>): {
  reads: Record<string, Partial<Record<ChartTf, ChartRead>>>;
  decisions: Record<string, LaneDecision & { blockedBy: string | null }>;
} {
  const out: Record<string, Partial<Record<ChartTf, ChartRead>>> = {};
  for (const sym of new Set(lanes.map((l) => l.symbol))) {
    const r: Partial<Record<ChartTf, ChartRead>> = {};
    for (const tf of ["5m", "15m", "1H", "4H"] as ChartTf[]) {
      const x = reads.get(`${accountId}|${sym}|${tf}`);
      if (x) r[tf] = x;
    }
    out[sym] = r;
  }
  const dec: Record<string, LaneDecision & { blockedBy: string | null }> = {};
  for (const l of lanes) {
    const d = decisions.get(l.id);
    if (d) dec[l.id] = { ...d, blockedBy: d.step === "blocked" ? blockedBy(d.message) : null };
  }
  return { reads: out, decisions: dec };
}

/** For tests. */
export function _resetBoard(): void {
  reads.clear();
  decisions.clear();
  memo.clear();
}
