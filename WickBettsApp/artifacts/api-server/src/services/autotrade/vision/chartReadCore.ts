// The pure part of the AI chart read (chartRead.ts): parsing and checking the model's reply, the
// latest read per market, and what a read means for a trade. No I/O; chartRead.test.ts.

import { randomUUID } from "node:crypto";
import type { Side } from "../strategy.js";

export const CHART_READ = {
  everyMin: Number(process.env.VISION_READ_EVERY_MIN) > 0 ? Number(process.env.VISION_READ_EVERY_MIN) : 60,
  /** A read older than this no longer counts. */
  maxAgeMs: 3 * 3_600_000,
  /** Entry must be within this many 1H ATR of the last close. */
  entryAtr: 3,
  minRR: 1,
  /** Against a trade at this confidence or more: the trade is blocked. */
  blockConfidence: 0.8,
  /** With levels at this confidence or more: sent as a trade idea. */
  ideaConfidence: 0.7,
  windowBars: 120,
} as const;

export type ReadBias = "long" | "short" | "neutral";
export interface ChartRead {
  id: string;
  symbol: string | null;
  source: "agent" | "upload";
  at: number;
  bias: ReadBias;
  /** 0–1. */
  confidence: number;
  entry: number | null;
  stop: number | null;
  target: number | null;
  rr: number | null;
  /** Short reasons, most important first. */
  why: string[];
  invalidation: string | null;
  /** The timeframe the model read the setup on (its own words: "1H", "15m"). */
  timeframe: string | null;
  /** True when the levels were checked against the market's real prices. */
  checked: boolean;
  /** What the check dropped or changed. */
  note: string | null;
}

export const READ_SYSTEM = `You are a professional discretionary trader reading chart screenshots. Read the trend, structure (higher highs / lower lows), key levels, liquidity grabs (long wicks through swing highs / lows that close back inside), candlestick signals at levels, volume-profile levels (POC, VAH, VAL) and momentum. Decide one trade bias for the next few hours: long, short, or neutral when there is no clean trade. Give a precise entry (price or the middle of the entry zone), a stop beyond the level that proves the idea wrong, and a realistic first target at the next level. Be honest about confidence (0 to 1): 0.5 is a coin flip, 0.8+ is a clear, textbook setup.

Reply with JSON only:
{"bias":"long|short|neutral","confidence":0.0,"timeframe":"1H","entry":0,"stop":0,"target":0,"why":["reason 1","reason 2","reason 3"],"invalidation":"what would prove it wrong"}
Use numbers from the chart's price axis. Neutral: entry, stop and target may be null.`;

const latest = new Map<string, ChartRead>();

const num = (x: unknown): number | null => (typeof x === "number" && Number.isFinite(x) ? x : typeof x === "string" && x.trim() !== "" && Number.isFinite(Number(x.replace(/,/g, ""))) ? Number(x.replace(/,/g, "")) : null);

/** The model's reply → a read, levels checked against the market when given. Pure. */
export function parseRead(raw: unknown, ctx: { symbol: string | null; source: ChartRead["source"]; at: number; lastClose?: number | null; atr?: number | null }): ChartRead | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const b = String(r.bias ?? "").toLowerCase();
  const bias: ReadBias = b.startsWith("long") || b === "buy" ? "long" : b.startsWith("short") || b === "sell" ? "short" : "neutral";
  const confidence = Math.max(0, Math.min(1, num(r.confidence) ?? 0.5));
  let entry = num(r.entry);
  let stop = num(r.stop);
  let target = num(r.target);
  const why = Array.isArray(r.why) ? r.why.map((x) => String(x).slice(0, 200)).filter(Boolean).slice(0, 4) : typeof r.why === "string" ? [r.why.slice(0, 200)] : [];
  const notes: string[] = [];
  const checked = ctx.lastClose != null && ctx.atr != null && ctx.atr > 0;
  if (bias === "neutral") {
    entry = stop = target = null;
  } else if (entry !== null && stop !== null && target !== null) {
    const up = bias === "long";
    const sidesOk = up ? stop < entry && target > entry : stop > entry && target < entry;
    if (!sidesOk) {
      notes.push("stop / target on the wrong side of the entry: levels dropped");
      entry = stop = target = null;
    } else if (checked && Math.abs(entry - ctx.lastClose!) > CHART_READ.entryAtr * ctx.atr!) {
      notes.push(`entry ${entry} is more than ${CHART_READ.entryAtr} ATR from the last close ${ctx.lastClose}: levels dropped`);
      entry = stop = target = null;
    } else if (Math.abs(target - entry) / Math.abs(entry - stop) < CHART_READ.minRR) {
      notes.push("target closer than the stop (under 1:1): levels dropped");
      entry = stop = target = null;
    }
  } else {
    entry = stop = target = null;
  }
  const rr = entry !== null && stop !== null && target !== null ? Number((Math.abs(target - entry) / Math.abs(entry - stop)).toFixed(2)) : null;
  return {
    id: randomUUID(),
    symbol: ctx.symbol,
    source: ctx.source,
    at: ctx.at,
    bias,
    confidence: Number(confidence.toFixed(2)),
    entry,
    stop,
    target,
    rr,
    why,
    invalidation: typeof r.invalidation === "string" ? r.invalidation.slice(0, 200) : null,
    timeframe: typeof r.timeframe === "string" ? r.timeframe.slice(0, 10) : null,
    checked,
    note: notes.length ? notes.join("; ") : null,
  };
}

/** What the latest read says about a trade, for the setup edge and the block. */
export function readInputFor(symbol: string, side: Side, now = Date.now()): { read: ChartRead | null; part: number | null; against: ChartRead | null } {
  const r = latest.get(symbol);
  if (!r || now - r.at > CHART_READ.maxAgeMs || r.bias === "neutral") return { read: r ?? null, part: null, against: null };
  const withIt = (r.bias === "long") === (side === "buy");
  return { read: r, part: withIt ? r.confidence : -r.confidence, against: !withIt && r.confidence >= CHART_READ.blockConfidence ? r : null };
}

export const readAgainstText = (r: ChartRead) => `AI chart read is ${r.bias.toUpperCase()} at ${Math.round(r.confidence * 100)}%${r.why[0] ? ` (${r.why[0]})` : ""}`;

export function latestChartRead(symbol: string): ChartRead | null {
  return latest.get(symbol) ?? null;
}


export function setLatestRead(r: ChartRead): void {
  if (r.symbol) latest.set(r.symbol, r);
}

export function latestReads(): ChartRead[] {
  return [...latest.values()];
}

/** For tests. */
export function _setRead(r: ChartRead): void {
  setLatestRead(r);
}
