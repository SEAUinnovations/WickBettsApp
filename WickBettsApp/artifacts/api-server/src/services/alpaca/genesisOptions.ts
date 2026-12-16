// GenesisFX playbooks for the options lanes. Pure: no I/O (tested in genesisOptions.test.ts).
//
// An options lane can now take its signal from the same playbooks the
// GenesisFX bot trades (pipeline.ts): S/R + FVG + RSI, EMA 9/21 trend cross,
// chart pattern → 5m entry, opening-range break & retest, and candles at key
// levels. The playbook reads the UNDERLYING's chart: a long idea buys a call,
// a short idea buys a put, and the idea's own stop and target on the
// underlying become exits for the option (alongside the option's target,
// stop, trail and time stop).
//
// Confluence works the same way as GenesisFX (confluence.ts): every backtest
// trade is tagged with what the SMA stack, volume, order flow, profile,
// relative volume, session and candles said at entry; a confluence that
// proved an edge on the lane's backtest blocks live when it disagrees.
// Greeks are the options-only addition, as information: delta, payoff after
// theta and the spread are read and logged on every entry, but only a wide
// spread blocks. Price action and volume on the entry candle (flow.ts) decide.

import { evaluatorForPlaybook, mtfEntry, playbookByKey, TF_MS, type Playbook } from "../autotrade/pipeline.js";
import { aggregate, detectThesis, MTF_DEFAULTS } from "../autotrade/patterns.js";
import type { Bar, TradeIdea } from "../autotrade/strategy.js";
import { sessionTag, smaSeriesFrom, smaTag, volumeTags, type Tags } from "../autotrade/confluence.js";
import { candleTag } from "../autotrade/candles.js";
import type { VBar } from "../autotrade/volume.js";
import { edgeScore, edgeTags, type EdgeRead, type EdgeWeights } from "../autotrade/setupScore.js";

/** "orb" = the original opening-range breakout; the rest are GenesisFX playbook keys. */
export const OPTION_SIGNALS = ["orb", "smc_15m", "ema_15m", "pattern_15m", "pattern_30m", "pattern_1h", "pattern_1h_orb", "orb_15m", "orb_1h", "candles_5m", "candles_15m"] as const;
export type OptionSignal = (typeof OPTION_SIGNALS)[number];
export const GENESIS_SIGNALS = OPTION_SIGNALS.filter((s) => s !== "orb") as Exclude<OptionSignal, "orb">[];

export const isGenesisSignal = (s: string | undefined): s is Exclude<OptionSignal, "orb"> => !!s && s !== "orb" && (OPTION_SIGNALS as readonly string[]).includes(s);

export function signalLabel(s: OptionSignal): string {
  if (s === "orb") return "ORB";
  const pb = playbookByKey(s);
  return pb ? `GenesisFX ${pb.name} (${pb.type === "mtf_pattern" ? `${pb.thesisTf} → ${pb.timeframe}` : pb.timeframe})` : s;
}

const FIVE = 300_000;

/** Bars of a timeframe that have fully closed by `closeT` (5m input, oldest first). */
export function closedOn(bars5: Bar[], tfMs: number, closeT: number): Bar[] {
  if (tfMs <= FIVE) return bars5.filter((b) => b.t + FIVE <= closeT);
  const agg = aggregate(bars5.filter((b) => b.t + FIVE <= closeT), tfMs);
  // Keep the volume (aggregate() drops it) so the volume confluences can read the bars.
  const vol = new Map<number, number>();
  for (const b of bars5 as VBar[]) if (b.t + FIVE <= closeT) vol.set(Math.floor(b.t / tfMs) * tfMs, (vol.get(Math.floor(b.t / tfMs) * tfMs) ?? 0) + (b.v ?? 0));
  return agg.filter((b) => b.t + tfMs <= closeT).map((b) => ({ ...b, v: vol.get(b.t) ?? 0 }) as VBar);
}

/**
 * The playbook's idea at the 5m candle that just closed (closeT), or null.
 * Only an idea from the bar that closed at closeT counts (a fresh signal).
 */
export function genesisIdea(signal: Exclude<OptionSignal, "orb">, bars5: Bar[], symbol: string, closeT: number): TradeIdea | null {
  const pb = playbookByKey(signal);
  if (!pb) return null;
  const tfMs = TF_MS[pb.timeframe];
  // A 15m / 1H playbook only decides when one of its own candles closes.
  if (closeT % tfMs !== 0) return null;
  if (pb.type === "mtf_pattern") return mtfIdea(pb, bars5, symbol, closeT);
  const ev = evaluatorForPlaybook(pb, symbol);
  const bars = closedOn(bars5, tfMs, closeT);
  if (bars.length < ev.warmup) return null;
  const idea = ev.evaluate(bars.slice(-ev.window));
  return idea && idea.barTime + tfMs === closeT ? idea : null;
}

function mtfIdea(pb: Playbook, bars5: Bar[], symbol: string, closeT: number): TradeIdea | null {
  const htfMs = TF_MS[pb.thesisTf ?? "1H"];
  const htf = closedOn(bars5, htfMs, closeT);
  if (htf.length < 30) return null;
  const thesis = detectThesis(htf.slice(-300), htfMs, MTF_DEFAULTS);
  if (!thesis || closeT - FIVE >= thesis.expiresAt) return null;
  const ltf = closedOn(bars5, FIVE, closeT).slice(-200);
  const idea = mtfEntry(thesis, ltf, pb.entry ?? "bos", symbol, pb.orbMinutes);
  return idea && idea.barTime + FIVE === closeT ? idea : null;
}

/** GenesisFX confluence tags at entry, from the underlying's bars closed by then. */
export function entryTags(bars5: Bar[], signal: Exclude<OptionSignal, "orb">, idea: TradeIdea, closeT: number): Tags {
  const pb = playbookByKey(signal)!;
  const tfMs = TF_MS[pb.timeframe];
  const window = closedOn(bars5, tfMs, closeT).slice(-240) as VBar[];
  const series = smaSeriesFrom(closedOn(bars5, tfMs, closeT), tfMs);
  return { ...volumeTags(window, idea.side), sma: smaTag(series, closeT, idea.side), session: sessionTag(closeT - FIVE), candles: candleTag(window, idea.side), ...edgeTags(window, idea.side) };
}

/** The setup-edge read (price action + order flow + volume) on the underlying at entry. */
export function entryEdge(bars5: Bar[], signal: Exclude<OptionSignal, "orb">, idea: TradeIdea, closeT: number, opts: { baseWinRate?: number | null; rr?: number | null; weights?: EdgeWeights | null }): EdgeRead {
  const pb = playbookByKey(signal)!;
  const tfMs = TF_MS[pb.timeframe];
  return edgeScore(closedOn(bars5, tfMs, closeT).slice(-240) as VBar[], idea.side, opts);
}

/** Options entries engage at the moderate bar: a non-negative edge and +0.10R expected on the underlying. */
export const OPTIONS_EDGE_GATE = { minE: 0, minEV: 0.1 } as const;

/** Underlying stop and target levels from an idea. */
export function underlyingLevels(idea: TradeIdea, fallbackRR: number): { stop: number; target: number } {
  const dir = idea.side === "buy" ? 1 : -1;
  const tgt = idea.targetDistance ?? idea.stopDistance * fallbackRR;
  return { stop: idea.referencePrice - dir * idea.stopDistance, target: idea.referencePrice + dir * tgt };
}

/** Has the underlying hit the idea's stop or target? (calls: long the underlying, puts: short). */
export function underlyingExit(side: "call" | "put", spot: number, lv: { stop: number; target: number }): "underlying stop" | "underlying target" | null {
  if (!(spot > 0)) return null;
  if (side === "call") return spot <= lv.stop ? "underlying stop" : spot >= lv.target ? "underlying target" : null;
  return spot >= lv.stop ? "underlying stop" : spot <= lv.target ? "underlying target" : null;
}

// ── Greeks: the options-only confluence ───────────────────────────────────

export const GREEKS = {
  /** |delta| band: far OTM lottery tickets and deep ITM stock substitutes are both out. */
  minDelta: 0.25,
  maxDelta: 0.7,
  /** Bid/ask spread at most this % of mid. */
  maxSpreadPct: 15,
  /** Delta × move to the underlying target, less theta to the time stop, must be at least this share of the premium. */
  minPayoffPct: 25,
} as const;

export interface GreeksRead {
  ok: boolean;
  reason: string;
  tags: { delta: boolean | null; spread: boolean | null; payoff: boolean | null };
  /** Estimated option gain at the underlying target, $ per share. */
  payoff: number | null;
}

/**
 * Greeks confluence for one contract. Missing data never blocks (that check is
 * just skipped and noted); a present Greek that's out of band does.
 * daysToTimeStop: trading days of theta paid if held to the time stop (intraday: minutes left / 390).
 */
export function greeksConfluence(q: { bid: number; ask: number; mid: number; delta: number | null; theta: number | null }, moveToTarget: number, daysToTimeStop: number): GreeksRead {
  const notes: string[] = [];
  const d = q.delta === null || !Number.isFinite(q.delta) ? null : Math.abs(q.delta);
  const delta = d === null ? null : d >= GREEKS.minDelta && d <= GREEKS.maxDelta;
  notes.push(d === null ? "delta n/a" : `delta ${d.toFixed(2)}`);
  const mid = q.mid > 0 ? q.mid : (q.bid + q.ask) / 2;
  const spreadPct = mid > 0 && q.ask > 0 && q.bid > 0 ? ((q.ask - q.bid) / mid) * 100 : null;
  const spread = spreadPct === null ? null : spreadPct <= GREEKS.maxSpreadPct;
  notes.push(spreadPct === null ? "spread n/a" : `spread ${spreadPct.toFixed(0)}%`);
  let payoff: number | null = null;
  let payoffOk: boolean | null = null;
  if (d !== null && q.ask > 0) {
    payoff = d * Math.abs(moveToTarget) - Math.abs(q.theta ?? 0) * Math.max(0, daysToTimeStop);
    payoffOk = payoff >= (q.ask * GREEKS.minPayoffPct) / 100;
    notes.push(`≈${payoff >= 0 ? "+" : ""}${((payoff / q.ask) * 100).toFixed(0)}% at the target after theta`);
  }
  const tags = { delta, spread, payoff: payoffOk };
  // Greeks inform, they don't decide (Dec 2026): delta and IV swing with momentum, so an
  // out-of-band delta or a thin payoff is noted, not a reason to skip. Price action and
  // volume (flow.ts) decide. The spread is a real cost paid twice, so it still blocks.
  const fail = spread === false ? `spread ${spreadPct!.toFixed(0)}% of mid (max ${GREEKS.maxSpreadPct}%)` : null;
  const watch = [delta === false ? `delta ${d!.toFixed(2)} outside ${GREEKS.minDelta}–${GREEKS.maxDelta}` : null, payoffOk === false ? "thin payoff at the target after theta" : null].filter(Boolean);
  return { ok: !fail, reason: fail ? `Greeks: ${fail}` : `Greeks (info only): ${notes.join(", ")}${watch.length ? `; watch: ${watch.join(", ")}` : ""}`, tags, payoff };
}
