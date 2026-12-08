// Live prices for every market, from three sources:
//   tradelocker  GenesisFX's own quotes (exact; polled every few seconds on
//                open positions, and on every order);
//   oanda        OANDA's streaming prices (free, tick by tick);
//   databento    CME micro futures, when DATABENTO_API_KEY is set.
// OANDA and futures prices sit a little off GenesisFX's (spread, and for
// futures the basis: tens of points on the Nasdaq). Each time a GenesisFX quote
// arrives the gap to every other source is measured and smoothed, so the
// streamed price can be shown "in GenesisFX terms". Orders never use it: they
// always check GenesisFX's own quote first.
//
// Breakout detection: each symbol's 15-minute range is kept from the stream;
// when price trades through it by a margin, listeners are told at once (the
// runner then checks that market as its candle closes, and the bell gets a
// heads-up), instead of finding out on the next poll.

export type PriceSource = "tradelocker" | "oanda" | "databento";

interface Tick {
  price: number;
  at: number;
}

const last = new Map<string, Partial<Record<PriceSource, Tick>>>();
/** symbol → source → smoothed (GenesisFX − source) gap. */
const basis = new Map<string, Partial<Record<PriceSource, number>>>();
const MAX_AGE_MS = 15_000;
const BASIS_ALPHA = 0.2;

export function setLive(symbol: string, price: number, source: PriceSource, at = Date.now()): void {
  if (!(price > 0) || !Number.isFinite(price)) return;
  const m = last.get(symbol) ?? {};
  m[source] = { price, at };
  last.set(symbol, m);
  if (source === "tradelocker") {
    // Measure the gap to every fresh non-GenesisFX price.
    const b = basis.get(symbol) ?? {};
    for (const s of ["oanda", "databento"] as const) {
      const t = m[s];
      if (!t || Math.abs(at - t.at) > 5_000) continue;
      const gap = price - t.price;
      b[s] = b[s] === undefined ? gap : b[s]! + BASIS_ALPHA * (gap - b[s]!);
    }
    basis.set(symbol, b);
  } else {
    trackRange(symbol, price, at, source);
  }
}

/** A stream heartbeat: its last prices are still current (the market just hasn't moved). */
export function touchSource(source: PriceSource, at = Date.now()): void {
  for (const m of last.values()) {
    const t = m[source];
    if (t && at - t.at < 120_000) t.at = at;
  }
}

/**
 * Best live price in GenesisFX terms: its own quote if fresh, else the freshest
 * stream with the measured gap added (null when nothing is fresh, or a stream has
 * never been compared to GenesisFX yet).
 */
export function livePrice(symbol: string, now = Date.now()): { price: number; source: PriceSource; at: number; corrected: boolean } | null {
  const m = last.get(symbol);
  if (!m) return null;
  const tl = m.tradelocker;
  const streams = (["oanda", "databento"] as const)
    .map((s) => ({ s, t: m[s] }))
    .filter((x): x is { s: "oanda" | "databento"; t: Tick } => !!x.t && now - x.t.at <= MAX_AGE_MS)
    .sort((a, b) => b.t.at - a.t.at);
  if (tl && now - tl.at <= 3_000) return { price: tl.price, source: "tradelocker", at: tl.at, corrected: false };
  for (const { s, t } of streams) {
    const gap = basis.get(symbol)?.[s];
    if (gap !== undefined) return { price: t.price + gap, source: s, at: t.at, corrected: true };
  }
  if (tl && now - tl.at <= MAX_AGE_MS) return { price: tl.price, source: "tradelocker", at: tl.at, corrected: false };
  return null;
}

/** GenesisFX's own last quote for a symbol (any age), for scaling P&L. */
export function lastBrokerPrice(symbol: string): number | null {
  return last.get(symbol)?.tradelocker?.price ?? null;
}

/**
 * Open P&L moved to the live price, from the broker's last figure:
 * pnl × (live − entry) / (brokerPrice − entry). Null when it can't be scaled.
 */
export function livePnl(pnl: number | null, entry: number, brokerPrice: number | null, live: number | null): number | null {
  if (pnl === null || brokerPrice === null || live === null) return pnl;
  const move = brokerPrice - entry;
  if (Math.abs(move) < Math.abs(entry) * 1e-5) return pnl;
  return (pnl * (live - entry)) / move;
}

// ── Breakout detection ─────────────────────────────────────────────────────

const RANGE_MS = 15 * 60_000;
/** Must trade this fraction of the range beyond it to count. */
const BREAK_MARGIN = 0.1;
const COOLDOWN_MS = 10 * 60_000;

interface Window {
  start: number;
  hi: number;
  lo: number;
}
const current = new Map<string, Window>();
const previous = new Map<string, Window>();
const lastBreak = new Map<string, number>();

export interface Breakout {
  symbol: string;
  dir: "up" | "down";
  price: number;
  level: number;
  rangeHigh: number;
  rangeLow: number;
  source: PriceSource;
  at: number;
}
type Listener = (b: Breakout) => void;
const listeners: Listener[] = [];

export function onBreakout(fn: Listener): void {
  listeners.push(fn);
}

function trackRange(symbol: string, price: number, at: number, source: PriceSource): void {
  // Ranges per source: OANDA and futures prices sit at different levels.
  const rk = `${symbol}:${source}`;
  const start = Math.floor(at / RANGE_MS) * RANGE_MS;
  let w = current.get(rk);
  if (!w || w.start !== start) {
    if (w) previous.set(rk, w);
    w = { start, hi: price, lo: price };
    current.set(rk, w);
  }
  w.hi = Math.max(w.hi, price);
  w.lo = Math.min(w.lo, price);
  // Breakout = through the previous completed 15-minute range.
  const p = previous.get(rk);
  if (!p || p.start !== start - RANGE_MS) return;
  const size = p.hi - p.lo;
  if (!(size > 0)) return;
  const up = price > p.hi + size * BREAK_MARGIN;
  const down = price < p.lo - size * BREAK_MARGIN;
  if (!up && !down) return;
  const key = `${symbol}:${up ? "up" : "down"}`;
  if (at - (lastBreak.get(key) ?? 0) < COOLDOWN_MS) return;
  lastBreak.set(key, at);
  // Report in GenesisFX terms when the gap is known.
  const gap = basis.get(symbol)?.[source] ?? 0;
  const b: Breakout = { symbol, dir: up ? "up" : "down", price: price + gap, level: (up ? p.hi : p.lo) + gap, rangeHigh: p.hi + gap, rangeLow: p.lo + gap, source, at };
  for (const fn of listeners) {
    try {
      fn(b);
    } catch {
      /* a listener must not break the feed */
    }
  }
}

export function liveSnapshot(now = Date.now()): Record<string, { price: number; source: PriceSource; at: number; corrected: boolean } | null> {
  const out: Record<string, { price: number; source: PriceSource; at: number; corrected: boolean } | null> = {};
  for (const sym of last.keys()) out[sym] = livePrice(sym, now);
  return out;
}

/** Tests only. */
export function _resetLive(): void {
  last.clear();
  basis.clear();
  current.clear();
  previous.clear();
  lastBreak.clear();
  listeners.length = 0;
}
