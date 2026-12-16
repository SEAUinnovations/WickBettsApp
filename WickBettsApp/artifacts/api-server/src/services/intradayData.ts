import { logger } from "../lib/logger.js";
import type { DailyBar } from "./technicalAnalysis.js";
import { YAHOO_HEADERS } from "./httpHeaders.js";

/**
 * Intraday/sub-daily OHLCV bars, used exclusively by the day-trade scan
 * (see signalScanner.ts's runDayTradeScan). Everywhere else in this app
 * ("Swing"/"LEAPS"/"Buy & Hold") intentionally works off daily bars — see
 * the note on marketHistory.ts. Day trades are the one style that actually
 * needs sub-daily resolution to mean anything, so this hits a different
 * data source: Yahoo Finance's public (undocumented, no API key) chart
 * endpoint, which is the only free source of real sub-daily bars available
 * without adding a paid market-data subscription (Nasdaq's public API, used
 * everywhere else in this app, does not expose historical intraday bars —
 * only a single latest-quote snapshot). This same endpoint also serves
 * continuous futures contracts (symbol + "=F", e.g. "ES=F", "MES=F") —
 * used by fetchFuturesHourlyBars below.
 */

interface YahooChartResult {
  timestamp?: number[];
  indicators?: {
    quote?: Array<{
      open?: (number | null)[];
      high?: (number | null)[];
      low?: (number | null)[];
      close?: (number | null)[];
      volume?: (number | null)[];
    }>;
  };
}

/** Yahoo serves the same chart API from two hosts; if one is blocked or down, try the other. */
export const YAHOO_HOSTS = ["query1.finance.yahoo.com", "query2.finance.yahoo.com"] as const;

// Yahoo rate-limits by IP (HTTP 429), and the server's IP is shared by every feature
// that calls it. Dec 16: the day-trade scan fired 5 requests at once and all were
// refused, every run. So: one request at a time, YAHOO_GAP_MS apart, and after a 429
// no requests for YAHOO_COOLDOWN_MS (last good bars are served meanwhile).
const YAHOO_GAP_MS = 1_200;
const YAHOO_COOLDOWN_MS = 5 * 60_000;
let yahooNext = 0;
let yahooCooldownUntil = 0;

async function yahooTurn(): Promise<void> {
  const now = Date.now();
  const at = Math.max(now, yahooNext);
  yahooNext = at + YAHOO_GAP_MS;
  if (at > now) await new Promise((r) => setTimeout(r, at - now));
}

/** Per-feed health, read by the auto-trader's data-health alerts. */
const lastFailWarn = new Map<string, number>();
export const yahooHealth = { lastOkAt: 0, lastErrorAt: 0, lastError: "" as string, servedFromCache: 0 };

/** Last good response per (symbol, interval, range), served if Yahoo is unreachable. */
const lastGood = new Map<string, { at: number; bars: DailyBar[] }>();
const LAST_GOOD_MAX_AGE_MS = 6 * 3_600_000;

function parseChart(json: { chart?: { result?: YahooChartResult[]; error?: unknown } }): DailyBar[] {
  if (json?.chart?.error) throw new Error(JSON.stringify(json.chart.error));
  const result = json?.chart?.result?.[0];
  const timestamps = result?.timestamp ?? [];
  const quote = result?.indicators?.quote?.[0];
  if (!quote || timestamps.length === 0) return [];

  const bars: DailyBar[] = [];
  for (let i = 0; i < timestamps.length; i++) {
    const close = quote.close?.[i];
    const open = quote.open?.[i];
    const high = quote.high?.[i];
    const low = quote.low?.[i];
    const volume = quote.volume?.[i];
    // Yahoo returns null for bars still forming (the current in-progress
    // interval) or for gaps around halts/thin pre/post windows — skip
    // rather than coercing to 0, which would corrupt RSI/volume math.
    if (close == null || open == null || high == null || low == null) continue;
    bars.push({
      date: new Date(timestamps[i] * 1000).toISOString(),
      open,
      high,
      low,
      close,
      volume: volume ?? 0,
    });
  }
  return bars;
}

async function fetchYahooBars(symbol: string, interval: string, range: string): Promise<DailyBar[]> {
  const key = `${symbol}|${interval}|${range}`;
  let lastErr: unknown = null;
  for (const host of Date.now() < yahooCooldownUntil ? [] : YAHOO_HOSTS) {
    try {
      await yahooTurn();
      const url = `https://${host}/v8/finance/chart/${encodeURIComponent(symbol)}?range=${range}&interval=${interval}&includePrePost=false`;
      const res = await fetch(url, { headers: YAHOO_HEADERS, signal: AbortSignal.timeout(10_000) });
      if (res.status === 429) {
        yahooCooldownUntil = Date.now() + YAHOO_COOLDOWN_MS;
        throw new Error(`HTTP 429 from ${host} (rate limited: Yahoo paused for ${YAHOO_COOLDOWN_MS / 60_000} min)`);
      }
      if (!res.ok) throw new Error(`HTTP ${res.status} from ${host}`);
      const bars = parseChart((await res.json()) as { chart?: { result?: YahooChartResult[]; error?: unknown } });
      if (!bars.length) throw new Error(`no bars from ${host} (HTTP ${res.status})`);
      lastGood.set(key, { at: Date.now(), bars });
      yahooHealth.lastOkAt = Date.now();
      return bars;
    } catch (err) {
      lastErr = err;
    }
  }
  if (lastErr === null && Date.now() < yahooCooldownUntil) lastErr = new Error(`Yahoo paused after a rate limit until ${new Date(yahooCooldownUntil).toISOString().slice(11, 19)} UTC`);
  yahooHealth.lastErrorAt = Date.now();
  yahooHealth.lastError = lastErr instanceof Error ? lastErr.message : String(lastErr);
  const cached = lastGood.get(key);
  if (cached && Date.now() - cached.at < LAST_GOOD_MAX_AGE_MS) {
    yahooHealth.servedFromCache++;
    logger.warn({ symbol, interval, range, ageMin: Math.round((Date.now() - cached.at) / 60_000) }, "Yahoo unreachable on both hosts; serving last good bars");
    return cached.bars;
  }
  // Visible (warn), once an hour per symbol: the day-trade scan failed all of Dec 16 with the reason hidden at debug.
  const warnKey = `${symbol}|${interval}`;
  if (Date.now() - (lastFailWarn.get(warnKey) ?? 0) > 3_600_000) {
    lastFailWarn.set(warnKey, Date.now());
    logger.warn(`[yahoo] ${symbol} ${interval}/${range} failed on both hosts: ${yahooHealth.lastError}`);
  } else logger.debug({ err: lastErr, symbol, interval, range }, "Yahoo bars fetch failed on both hosts");
  return [];
}

/**
 * 15-minute stock/ETF bars over 5 days. Kept as a general-purpose helper —
 * not currently called by the day-trade scan (see fetchFuturesHourlyBars
 * below, which is what runDayTradeScan actually uses), but left available
 * for any future sub-daily equity screening.
 */
export async function fetchStockIntradayBars(symbol: string): Promise<DailyBar[]> {
  return fetchYahooBars(symbol, "15m", "5d");
}

/**
 * Hourly bars for a continuous futures contract (Yahoo's "=F" ticker
 * convention — e.g. "MES=F", "ES=F", "NQ=F", "MNQ=F", "MGC=F"). 10 days of
 * hourly bars is comfortably enough history for technicalAnalysis.ts's
 * RSI(14)/20-bar support-resistance/breakout-retest structure detection
 * (needs 33+ bars — see detectBreakoutRetestEngulfing) while staying
 * recent enough that the structure it's reading is this week's, not stale.
 */
export async function fetchFuturesHourlyBars(symbol: string): Promise<DailyBar[]> {
  return fetchYahooBars(symbol, "60m", "10d");
}

/**
 * Hourly bars for any Yahoo symbol over a range ("10d", "60d", "1y", "2y";
 * Yahoo serves 60m bars for up to ~730 days). Used by the auto-trader's
 * intermarket agent for ^VIX, DX-Y.NYB (dollar index) and ^TNX (10-year yield).
 */
export async function fetchYahooHourlyBars(symbol: string, range: string): Promise<DailyBar[]> {
  return fetchYahooBars(symbol, "60m", range);
}

/**
 * Bars at any Yahoo interval ("15m", "60m", "1d") over a range. Used by the
 * member bots (services/members) for backtests and signals; Yahoo serves
 * 15m bars for ~60 days and 60m bars for ~730 days.
 */
export async function fetchYahooIntervalBars(symbol: string, interval: "15m" | "60m" | "1d", range: string): Promise<DailyBar[]> {
  return fetchYahooBars(symbol, interval, range);
}

/** Daily bars for any Yahoo symbol (stocks and ETFs), e.g. range "6mo". Includes today's bar while the session is open. */
export async function fetchYahooDailyBars(symbol: string, range: string): Promise<DailyBar[]> {
  return fetchYahooBars(symbol, "1d", range);
}

/**
 * Resamples 1-hour bars into 4-hour bars by grouping every 4 consecutive
 * input bars — used for the day-trade scan's higher-timeframe structure
 * read (see runDayTradeScan: "1hr to 4hr timeframe" per the trading spec).
 * Chronological grouping only (no session-boundary alignment — Yahoo's
 * hourly futures bars already span a near-24h session, so there's no
 * natural "4h candle" boundary to align to the way there would be for a
 * regular-hours-only equity).
 */
export function resampleTo4Hour(hourlyBars: DailyBar[]): DailyBar[] {
  const out: DailyBar[] = [];
  for (let i = 0; i < hourlyBars.length; i += 4) {
    const group = hourlyBars.slice(i, i + 4);
    if (group.length === 0) continue;
    out.push({
      date: group[0].date,
      open: group[0].open,
      high: Math.max(...group.map((b) => b.high)),
      low: Math.min(...group.map((b) => b.low)),
      close: group[group.length - 1].close,
      volume: group.reduce((s, b) => s + b.volume, 0),
    });
  }
  return out;
}
