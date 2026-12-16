// SPX index data for the 0DTE model (Yahoo: ^GSPC 5-minute bars, ^VIX daily).
// Alpaca has no index option data, so SPX 0DTE lanes price contracts with the
// Black-Scholes model in zeroDte.ts from these.

import { YAHOO_HEADERS } from "../httpHeaders.js";
import { YAHOO_HOSTS } from "../intradayData.js";
import { nyDate, type Bar5 } from "./zeroDte.js";
import { stockBars } from "../alpaca/client.js";
import { logger } from "../../lib/logger.js";
import { SPY_TO_SPX, rangeMs, realizedVolBars, scaleBars } from "./spxFallback.js";

/** Last good answer per request: a later rate limit (HTTP 429) falls back to it for up to 6 hours. */
const lastGood = new Map<string, { at: number; bars: Bar5[] }>();
const STALE_OK_MS = 6 * 3_600_000;

/**
 * Yahoo chart bars. Yahoo rate-limits bursts (HTTP 429), so each host is tried
 * up to three passes with a pause between them, and a recent good answer is
 * used before giving up.
 */
export async function yahooChart(symbol: string, interval: string, range: string): Promise<Bar5[]> {
  const key = `${symbol}|${interval}|${range}`;
  let last: unknown = null;
  for (const waitMs of [0, 5_000, 15_000]) {
    if (waitMs) await new Promise((r) => setTimeout(r, waitMs));
    try {
      const bars = await yahooChartOnce(symbol, interval, range);
      lastGood.set(key, { at: Date.now(), bars });
      return bars;
    } catch (err) {
      last = err;
      // Only a rate limit is worth waiting out; anything else won't change in 15 seconds.
      if (!/HTTP 429/.test(err instanceof Error ? err.message : String(err))) break;
    }
  }
  const cached = lastGood.get(key);
  if (cached && Date.now() - cached.at < STALE_OK_MS) return cached.bars;
  // Yahoo blocks cloud servers often: rebuild SPX / VIX from SPY on Alpaca instead of skipping.
  const fb = await spyFallback(symbol, interval, range).catch((err) => {
    logger.warn(`[spx] SPY fallback for ${symbol} failed: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  });
  if (fb && fb.length) {
    lastGood.set(key, { at: Date.now(), bars: fb });
    logger.info(`[spx] ${symbol} ${interval}/${range} from SPY on Alpaca (Yahoo: ${last instanceof Error ? last.message : String(last)})`);
    return fb;
  }
  throw last instanceof Error ? last : new Error(String(last));
}

async function spyFallback(symbol: string, interval: string, range: string): Promise<Bar5[] | null> {
  const end = new Date();
  if (symbol === "^GSPC") {
    const start = new Date(end.getTime() - rangeMs(range));
    const bars = await stockBars("SPY", start.toISOString(), end.toISOString(), interval === "1d" ? "1Day" : "5Min");
    return scaleBars(bars, SPY_TO_SPX);
  }
  if (symbol === "^VIX") {
    const start = new Date(end.getTime() - rangeMs(range) - 45 * 86_400_000);
    return realizedVolBars(await stockBars("SPY", start.toISOString(), end.toISOString(), "1Day"));
  }
  return null;
}

async function yahooChartOnce(symbol: string, interval: string, range: string): Promise<Bar5[]> {
  let last: unknown = null;
  for (const host of YAHOO_HOSTS) {
    try {
      const res = await fetch(`https://${host}/v8/finance/chart/${encodeURIComponent(symbol)}?range=${range}&interval=${interval}&includePrePost=false`, { headers: YAHOO_HEADERS, signal: AbortSignal.timeout(15_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status} from ${host}`);
      const j: any = await res.json();
      const r = j?.chart?.result?.[0];
      const ts: number[] = r?.timestamp ?? [];
      const q = r?.indicators?.quote?.[0] ?? {};
      const out: Bar5[] = [];
      for (let i = 0; i < ts.length; i++) {
        const [o, h, l, c] = [q.open?.[i], q.high?.[i], q.low?.[i], q.close?.[i]];
        if ([o, h, l, c].every((v) => typeof v === "number" && v > 0)) out.push({ t: ts[i]! * 1000, o, h, l, c });
      }
      if (out.length) return out;
      throw new Error(`no bars from ${host}`);
    } catch (err) {
      last = err;
    }
  }
  throw new Error(`SPX data unavailable: ${last instanceof Error ? last.message : String(last)}`);
}

let vixCache: { at: number; byDate: Map<string, number> } | null = null;
/** Daily VIX closes by New York date (cached 30 min). */
export async function vixByDate(): Promise<Map<string, number>> {
  if (vixCache && Date.now() - vixCache.at < 30 * 60_000) return vixCache.byDate;
  const vix = await yahooChart("^VIX", "1d", "6mo");
  vixCache = { at: Date.now(), byDate: new Map(vix.map((b) => [nyDate(b.t), b.c])) };
  return vixCache.byDate;
}

/** Prior trading day's VIX close: what was known at the open (no look-ahead). */
export async function vixFor(date: string): Promise<number | null> {
  const m = await vixByDate();
  const prev = [...m.keys()].filter((d) => d < date).sort().pop();
  return prev ? m.get(prev) ?? null : null;
}
