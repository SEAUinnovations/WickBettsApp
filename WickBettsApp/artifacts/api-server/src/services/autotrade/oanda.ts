// OANDA v20 candles: BACKUP price source only. TradeLocker stays primary for
// every price the bot trades on; OANDA is asked only when a TradeLocker history
// request fails (rate-limit pause, outage). Bars that came from here are tagged
// so the runner keeps managing open trades but opens no new ones on them
// (OANDA's index/metal prices sit a little off GenesisFX's).
//
// Token: OANDA_API_TOKEN (practice or live; the host is detected).
// Docs: https://developer.oanda.com/rest-live-v20/instrument-ep/

import { logger } from "../../lib/logger.js";
import type { Bar } from "./strategy.js";
import type { CanonSymbol } from "./symbols.js";

export const OANDA_INSTRUMENT: Partial<Record<CanonSymbol, string>> = {
  NAS100: "NAS100_USD",
  US30: "US30_USD",
  SPX500: "SPX500_USD",
  XAUUSD: "XAU_USD",
  XAGUSD: "XAG_USD",
  GBPJPY: "GBP_JPY",
  EURUSD: "EUR_USD",
  GBPUSD: "GBP_USD",
  USDJPY: "USD_JPY",
  AUDUSD: "AUD_USD",
  USDCAD: "USD_CAD",
  USDCHF: "USD_CHF",
  NZDUSD: "NZD_USD",
  BTCUSD: "BTC_USD",
  ETHUSD: "ETH_USD",
};

const GRANULARITY: Record<string, string> = {
  "1m": "M1",
  "5m": "M5",
  "15m": "M15",
  "30m": "M30",
  "1H": "H1",
  "4H": "H4",
  "1D": "D",
};

const HOSTS = ["https://api-fxpractice.oanda.com", "https://api-fxtrade.oanda.com"];
let host: string | null = null;
let lastError: string | null = null;
let lastUsedAt: number | null = null;
let uses = 0;

export function oandaConfigured(): boolean {
  return Boolean(process.env.OANDA_API_TOKEN?.trim());
}

export function oandaStatus() {
  return { configured: oandaConfigured(), host: host ? (host.includes("practice") ? "practice" : "live") : null, lastUsedAt, uses, lastError };
}

/** Marks bars as backup data (non-enumerable, so it survives filters only on this array). */
export function tagBackup(bars: Bar[]): Bar[] {
  Object.defineProperty(bars, "backup", { value: "oanda", enumerable: false });
  return bars;
}
export function isBackup(bars: unknown): boolean {
  return Boolean(bars && (bars as { backup?: string }).backup);
}

export function parseCandles(json: any): Bar[] {
  const out: Bar[] = [];
  for (const c of Array.isArray(json?.candles) ? json.candles : []) {
    const m = c?.mid;
    const b: Bar & { v?: number } = { t: Date.parse(c?.time), o: Number(m?.o), h: Number(m?.h), l: Number(m?.l), c: Number(m?.c) };
    if (Number.isFinite(Number(c?.volume))) b.v = Number(c.volume);
    if ([b.t, b.o, b.h, b.l, b.c].every(Number.isFinite)) out.push(b);
  }
  return out;
}

async function get(path: string): Promise<any> {
  const token = process.env.OANDA_API_TOKEN?.trim();
  if (!token) throw new Error("OANDA_API_TOKEN is not set");
  const tryHosts = host ? [host] : HOSTS;
  let last: Error | null = null;
  for (const h of tryHosts) {
    const res = await fetch(`${h}${path}`, {
      headers: { Authorization: `Bearer ${token}`, "Accept-Datetime-Format": "RFC3339" },
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 401 && !host) {
      last = new Error("token rejected");
      continue; // practice token on the live host or vice versa
    }
    const text = await res.text();
    if (!res.ok) throw new Error(`OANDA ${res.status}: ${text.slice(0, 160)}`);
    if (!host) {
      host = h;
      logger.info(`[oanda] backup feed ready (${h.includes("practice") ? "practice" : "live"} host)`);
    }
    return JSON.parse(text);
  }
  throw last ?? new Error("OANDA unreachable");
}

/** Mid-price candles for [fromMs, toMs]; null when OANDA can't price this symbol/timeframe. */
export async function oandaBars(sym: CanonSymbol, resolution: string, fromMs: number, toMs: number): Promise<Bar[] | null> {
  const instrument = OANDA_INSTRUMENT[sym];
  const granularity = GRANULARITY[resolution];
  if (!instrument || !granularity || !oandaConfigured()) return null;
  const barMs = { M1: 60_000, M5: 300_000, M15: 900_000, M30: 1_800_000, H1: 3_600_000, H4: 14_400_000, D: 86_400_000 }[granularity]!;
  // OANDA caps a request at 5000 candles: page forward.
  const seen = new Map<number, Bar>();
  try {
    for (let start = fromMs; start < toMs; start += barMs * 4_500) {
      const end = Math.min(toMs, start + barMs * 4_500);
      const q = new URLSearchParams({
        price: "M",
        granularity,
        from: new Date(start).toISOString(),
        to: new Date(Math.min(end, Date.now())).toISOString(),
      });
      if (start >= Date.now()) break;
      for (const b of parseCandles(await get(`/v3/instruments/${instrument}/candles?${q}`))) seen.set(b.t, b);
    }
    lastError = null;
  } catch (err) {
    lastError = err instanceof Error ? err.message : String(err);
    logger.warn(`[oanda] ${sym} ${resolution}: ${lastError}`);
    return null;
  }
  lastUsedAt = Date.now();
  uses++;
  return tagBackup([...seen.values()].sort((a, b) => a.t - b.t));
}

// ── Hourly series for the market-context agents (DXY, yields, CFDs) ─────────
// OANDA's free v20 API: real-time candles, no per-minute credit budget like
// Twelve Data's free plan, so these refresh every couple of minutes.

const hourlyCache = new Map<string, { at: number; bars: Bar[] }>();
const HOURLY_TTL_MS = 2 * 60_000;

/** Last `hours` H1 mid candles for an OANDA instrument (incl. the forming bar). */
export async function oandaHourly(instrument: string, hours: number): Promise<Bar[]> {
  if (!oandaConfigured()) throw new Error("OANDA_API_TOKEN not set");
  const c = hourlyCache.get(instrument);
  if (c && Date.now() - c.at < HOURLY_TTL_MS && c.bars.length >= Math.min(hours, 4_900)) return c.bars;
  const count = Math.max(10, Math.min(5_000, Math.ceil(hours)));
  const bars = parseCandles(await get(`/v3/instruments/${instrument}/candles?price=M&granularity=H1&count=${count}`));
  if (bars.length < 5) throw new Error(`OANDA ${instrument}: only ${bars.length} candles`);
  hourlyCache.set(instrument, { at: Date.now(), bars });
  return bars;
}

/**
 * 10-year yield, hourly: the official Treasury daily yield as the anchor,
 * moved intraday by OANDA's 10-year T-note price (yield falls when the price
 * rises; ~7.8 years of modified duration).
 */
export function yieldFromNotePrice(note: Bar[], anchor: { t: number; y10: number }): Bar[] {
  if (!note.length) return [];
  const ref = note.reduce((best, b) => (Math.abs(b.t - anchor.t) < Math.abs(best.t - anchor.t) ? b : best), note[0]);
  const y = (p: number) => anchor.y10 - ((p / ref.c - 1) * 100) / 7.8;
  // Prices up = yields down, so the high/low swap.
  return note.map((b) => ({ t: b.t, o: y(b.o), h: y(b.l), l: y(b.h), c: y(b.c) }));
}
