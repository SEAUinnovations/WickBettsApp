// Pure helpers for the admin chart mode: candles, SMA overlays and the trade
// markers/levels drawn from what the bots documented (no DB, no network).
// The route in routes/chart.ts feeds these.

import { sma } from "./autotrade/sma.js";
import type { Bar } from "./autotrade/strategy.js";

export interface ChartBar extends Bar {
  v?: number;
}

export interface ChartMarker {
  t: number;
  price: number;
  /** entry = position opened; exit = fully closed; partial = part sold/closed; signal = logged only. */
  kind: "entry" | "exit" | "partial" | "signal";
  side: "long" | "short";
  label: string;
}

export interface ChartLevel {
  price: number;
  kind: "entry" | "stop" | "target" | "trail";
  label: string;
}

export const CHART_TFS = ["1m", "5m", "15m", "1H", "4H", "1D"] as const;
export type ChartTf = (typeof CHART_TFS)[number];
export const CHART_TF_MS: Record<ChartTf, number> = {
  "1m": 60_000,
  "5m": 300_000,
  "15m": 900_000,
  "1H": 3_600_000,
  "4H": 14_400_000,
  "1D": 86_400_000,
};

export function chartTf(v: unknown, fallback: ChartTf = "15m"): ChartTf {
  return (CHART_TFS as readonly string[]).includes(String(v)) ? (v as ChartTf) : fallback;
}

/** Groups smaller bars into tfMs buckets (UTC-aligned). Input must be ascending. */
export function aggregateBars(bars: ChartBar[], tfMs: number): ChartBar[] {
  const out: ChartBar[] = [];
  for (const b of bars) {
    const t = Math.floor(b.t / tfMs) * tfMs;
    const last = out[out.length - 1];
    if (last && last.t === t) {
      last.h = Math.max(last.h, b.h);
      last.l = Math.min(last.l, b.l);
      last.c = b.c;
      if (b.v !== undefined) last.v = (last.v ?? 0) + b.v;
    } else {
      out.push({ t, o: b.o, h: b.h, l: b.l, c: b.c, ...(b.v !== undefined ? { v: b.v } : {}) });
    }
  }
  return out;
}

/** GeckoTerminal OHLCV path pieces for a timeframe. */
export function geckoTimeframe(tf: ChartTf): { timeframe: "minute" | "hour" | "day"; aggregate: number } {
  switch (tf) {
    case "1m": return { timeframe: "minute", aggregate: 1 };
    case "5m": return { timeframe: "minute", aggregate: 5 };
    case "15m": return { timeframe: "minute", aggregate: 15 };
    case "1H": return { timeframe: "hour", aggregate: 1 };
    case "4H": return { timeframe: "hour", aggregate: 4 };
    case "1D": return { timeframe: "day", aggregate: 1 };
  }
}

/**
 * GeckoTerminal `data.attributes.ohlcv_list`: rows of
 * [unixSeconds, open, high, low, close, volume], newest first. Returns
 * ascending bars in ms.
 */
export function parseGeckoOhlcv(json: unknown): ChartBar[] {
  const list = (json as any)?.data?.attributes?.ohlcv_list;
  if (!Array.isArray(list)) return [];
  const bars: ChartBar[] = [];
  for (const row of list) {
    if (!Array.isArray(row) || row.length < 5) continue;
    const [t, o, h, l, c, v] = row.map(Number);
    if (![t, o, h, l, c].every((x) => Number.isFinite(x) && x >= 0) || t === 0) continue;
    bars.push({ t: t < 1e12 ? t * 1000 : t, o, h, l, c, ...(Number.isFinite(v) ? { v } : {}) });
  }
  const seen = new Map<number, ChartBar>();
  for (const b of bars) seen.set(b.t, b);
  return [...seen.values()].sort((a, b) => a.t - b.t);
}

/** First pool address from GeckoTerminal `/tokens/{mint}/pools` or DexScreener `/latest/dex/tokens/{mint}`. */
export function poolFromLookup(json: unknown): string | null {
  const gecko = (json as any)?.data;
  if (Array.isArray(gecko) && gecko.length) {
    const a = gecko[0]?.attributes?.address;
    if (typeof a === "string" && a) return a;
    const id = gecko[0]?.id;
    if (typeof id === "string" && id.includes("_")) return id.split("_").slice(1).join("_");
  }
  const pairs = (json as any)?.pairs;
  if (Array.isArray(pairs) && pairs.length) {
    const sorted = [...pairs].sort((a, b) => Number(b?.liquidity?.usd ?? 0) - Number(a?.liquidity?.usd ?? 0));
    const p = sorted[0]?.pairAddress;
    if (typeof p === "string" && p) return p;
  }
  return null;
}

/** 20/50/100 SMA lines aligned to the bars (null until each has enough bars). */
/** Puts the live price on the forming candle (or starts it), so charts move between polls. */
export function withLiveBar<T extends Bar>(bars: T[], tfMs: number, price: number, now = Date.now()): T[] {
  if (!(price > 0)) return bars;
  const start = Math.floor(now / tfMs) * tfMs;
  const out = [...bars];
  const last = out[out.length - 1];
  if (last && last.t === start) out[out.length - 1] = { ...last, c: price, h: Math.max(last.h, price), l: Math.min(last.l, price) };
  else if (!last || last.t < start) out.push({ t: start, o: last?.c ?? price, h: Math.max(last?.c ?? price, price), l: Math.min(last?.c ?? price, price), c: price } as T);
  return out;
}

export function smaOverlays(bars: Bar[]): Record<"20" | "50" | "100", Array<number | null>> {
  const closes = bars.map((b) => b.c);
  return { "20": sma(closes, 20), "50": sma(closes, 50), "100": sma(closes, 100) };
}

/** Close of the bar containing t (or the nearest one), to place a marker with no logged price. */
export function priceAt(bars: Bar[], t: number): number | null {
  if (!bars.length) return null;
  let best = bars[0]!;
  for (const b of bars) {
    if (b.t <= t) best = b;
    else break;
  }
  return best.c;
}

// ── Futures (GenesisFX) ───────────────────────────────────────────────────────

export interface FuturesEvent {
  kind: string;
  side: string | null;
  lots: number | null;
  entryPrice: number | null;
  stopLoss: number | null;
  takeProfit: number | null;
  message: string;
  createdAt: number;
}

export interface OpenFuturesPosition {
  side: "long" | "short";
  qty: number;
  avgPrice: number;
  unrealizedPl: number | null;
  /**
   * Stop and target the broker holds for this position (TradeLocker's open orders).
   * undefined: couldn't read them; null: the broker has none.
   */
  stop?: number | null;
  target?: number | null;
}

const sideOf = (s: string | null | undefined): "long" | "short" => (/sell|short/i.test(s ?? "") ? "short" : "long");

/**
 * Markers from the audit log: every order_placed is an entry at its logged
 * price; flattens are exits at the bar price. Levels: the open position's
 * entry plus SL/TP from the most recent order on the same side.
 */
export function futuresOverlay(events: FuturesEvent[], open: OpenFuturesPosition[], bars: Bar[]): { markers: ChartMarker[]; levels: ChartLevel[] } {
  const markers: ChartMarker[] = [];
  const sorted = [...events].sort((a, b) => a.createdAt - b.createdAt);
  for (const e of sorted) {
    if (e.kind === "order_placed" && e.entryPrice !== null) {
      const side = sideOf(e.side);
      markers.push({ t: e.createdAt, price: e.entryPrice, kind: "entry", side, label: `${side === "long" ? "Buy" : "Sell"}${e.lots ? ` ${e.lots} lots` : ""} @ ${fmt(e.entryPrice)}` });
    } else if (e.kind === "flatten" || e.kind === "position_closed") {
      const p = priceAt(bars, e.createdAt);
      if (p !== null) markers.push({ t: e.createdAt, price: p, kind: "exit", side: sideOf(e.side), label: e.message.slice(0, 60) });
    }
  }
  const levels: ChartLevel[] = [];
  for (const pos of open) {
    const name = `${pos.side === "long" ? "Long" : "Short"} ${pos.qty} @ ${fmt(pos.avgPrice)}`;
    levels.push({ price: pos.avgPrice, kind: "entry", label: name });
    if (pos.stop !== undefined || pos.target !== undefined) {
      // The broker's own stop and target for this position (what will actually fire).
      if (pos.stop) {
        const away = pos.side === "long" ? pos.stop >= pos.avgPrice : pos.stop <= pos.avgPrice;
        levels.push({ price: pos.stop, kind: away ? "trail" : "stop", label: `${away ? "Stop (locked in)" : "Stop"} ${fmt(pos.stop)} · ${name}` });
      } else if (pos.stop === null) {
        levels.push({ price: pos.avgPrice, kind: "stop", label: `No stop at the broker · ${name}` });
      }
      if (pos.target) levels.push({ price: pos.target, kind: "target", label: `Target ${fmt(pos.target)} · ${name}` });
      continue;
    }
    // Broker levels unknown: use the bot's order for this position only (same side, entry within 0.2%).
    const last = [...sorted].reverse().find((e) => e.kind === "order_placed" && sideOf(e.side) === pos.side && e.entryPrice !== null && Math.abs(e.entryPrice - pos.avgPrice) / pos.avgPrice < 0.002);
    const trail = last ? [...sorted].reverse().find((e) => e.kind === "trail" && e.stopLoss !== null && e.createdAt >= last.createdAt && sideOf(e.side) === pos.side) : undefined;
    if (trail?.stopLoss) levels.push({ price: trail.stopLoss, kind: "trail", label: `Trailing stop ${fmt(trail.stopLoss)} · ${name}` });
    else if (last?.stopLoss) levels.push({ price: last.stopLoss, kind: "stop", label: `Stop ${fmt(last.stopLoss)} · ${name}` });
    if (last?.takeProfit) levels.push({ price: last.takeProfit, kind: "target", label: `Target ${fmt(last.takeProfit)} · ${name}` });
  }
  return { markers, levels };
}

// ── pump.fun ─────────────────────────────────────────────────────────────────

export interface ExitRule {
  tp1Pct: number;
  tp1SellPct: number;
  tp2Pct: number;
  stopPct: number;
  trailPct: number;
}

export interface CryptoChartPosition {
  status: string;
  entryPriceSol: number;
  highPriceSol: number;
  lastPriceSol: number;
  tp1Done: boolean;
  openedAt: number;
  closedAt: number | null;
  exitReason: string | null;
}

export interface CryptoSellEvent {
  createdAt: number;
  message: string;
  priceSol: number | null;
}

/** Entry/sell markers and the exit rule's price levels (stop, TP1, TP2, trailing stop). */
export function cryptoOverlay(pos: CryptoChartPosition, rule: ExitRule, sells: CryptoSellEvent[], bars: Bar[]): { markers: ChartMarker[]; levels: ChartLevel[] } {
  const e = pos.entryPriceSol;
  const markers: ChartMarker[] = [{ t: pos.openedAt, price: e, kind: "entry", side: "long", label: `Buy @ ${fmt(e)} SOL` }];
  const sorted = [...sells].sort((a, b) => a.createdAt - b.createdAt);
  sorted.forEach((s, i) => {
    const price = s.priceSol ?? priceAt(bars, s.createdAt);
    if (price === null) return;
    const final = pos.status === "closed" && i === sorted.length - 1;
    markers.push({ t: s.createdAt, price, kind: final ? "exit" : "partial", side: "long", label: s.message.replace(/;.*$/, "").slice(0, 60) });
  });
  if (pos.status === "closed" && !sorted.length && pos.closedAt) {
    const p = priceAt(bars, pos.closedAt) ?? pos.lastPriceSol;
    markers.push({ t: pos.closedAt, price: p, kind: "exit", side: "long", label: pos.exitReason ?? "Closed" });
  }
  const levels: ChartLevel[] = [{ price: e, kind: "entry", label: `Entry ${fmt(e)}` }];
  if (pos.status === "open") {
    levels.push({ price: e * (1 - rule.stopPct / 100), kind: "stop", label: `Stop −${rule.stopPct}%` });
    if (!pos.tp1Done) levels.push({ price: e * (1 + rule.tp1Pct / 100), kind: "target", label: `TP1 +${rule.tp1Pct}% (sell ${rule.tp1SellPct}%)` });
    levels.push({ price: e * (1 + rule.tp2Pct / 100), kind: "target", label: `TP2 +${rule.tp2Pct}%` });
    if (pos.tp1Done && pos.highPriceSol > 0) levels.push({ price: pos.highPriceSol * (1 - rule.trailPct / 100), kind: "trail", label: `Trail −${rule.trailPct}% off high` });
  }
  return { markers, levels };
}

/** Compact price formatting that keeps memecoin decimals readable. */
export function fmt(n: number): string {
  if (!Number.isFinite(n)) return "—";
  const a = Math.abs(n);
  if (a === 0) return "0";
  if (a >= 1000) return n.toFixed(2);
  if (a >= 1) return n.toFixed(a >= 100 ? 2 : 4);
  const digits = Math.min(12, Math.max(4, -Math.floor(Math.log10(a)) + 3));
  return n.toFixed(digits);
}
