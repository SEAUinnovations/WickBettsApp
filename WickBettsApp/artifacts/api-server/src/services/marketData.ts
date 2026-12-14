// Real market data for the bots from free APIs that work from a cloud server
// (Yahoo throttles Railway, so it's now the last resort, not the first).
//
//   Gold, silver, GBP/JPY      Twelve Data (TWELVE_DATA_API_KEY; free: 8/min, 800/day)
//   Nasdaq 100 / S&P / Dow     Twelve Data ETFs (QQQ/SPY/DIA) scaled to the live
//                              index level (CBOE delayed quote, else Nasdaq)
//   VIX                        Twelve Data VIXY scaled to the live VIX (CBOE)
//   Dollar index (DXY)         computed from its six FX pairs (Twelve Data)
//   10-year yield              US Treasury daily par-yield file (no key)
//   BTC / ETH / SOL            Coinbase Exchange candles (no key)
//   anything that fails        Yahoo, then the last good copy (6h)
//
// Every series is hourly bars, oldest first. dataSources() reports which
// source served each one, for the admin screen and the logs.

import { logger } from "../lib/logger.js";
import { fetchYahooHourlyBars } from "./intradayData.js";
import { oandaConfigured, oandaHourly, yieldFromNotePrice } from "./autotrade/oanda.js";
import {
  CreditBudget,
  DXY_PAIRS,
  dailyToHourly,
  parseCboeVixHistory,
  dxyFromPairs,
  parseCboeQuote,
  parseCoinbase,
  parseNasdaqQuote,
  parseTreasuryCsv,
  parseTwelve,
  scaleBars,
  type HBar,
} from "./marketDataParse.js";

const HOUR = 3_600_000;

export type SeriesKey =
  | "NAS100" | "US30" | "SPX500" | "XAUUSD" | "XAGUSD" | "GBPJPY"
  | "EURUSD" | "GBPUSD" | "AUDUSD" | "USDCAD" | "USDCHF" | "NZDUSD"
  | "BTCUSD" | "ETHUSD" | "SOLUSD"
  | "VIX" | "DXY" | "US10Y" | "USDJPY";

export interface SeriesResult {
  bars: HBar[];
  /** e.g. "Twelve Data XAU/USD", "QQQ scaled to NDX (CBOE)", "Coinbase BTC-USD". */
  source: string;
}

export interface SourceStatus {
  key: SeriesKey;
  source: string | null;
  bars: number;
  lastBarAt: number | null;
  fetchedAt: number | null;
  error: string | null;
}

// ── HTTP ─────────────────────────────────────────────────────────────────────

const UA = { "User-Agent": "Mozilla/5.0 (compatible; WickBetts/1.0)", Accept: "application/json, text/csv, */*" };

async function getJson(url: string, headers: Record<string, string> = {}, timeoutMs = 12_000): Promise<unknown> {
  const res = await fetch(url, { headers: { ...UA, ...headers }, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`${new URL(url).host} → HTTP ${res.status}`);
  return res.json();
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ── Twelve Data (credit-budgeted, cached per symbol) ────────────────────────

const budget = new CreditBudget(8, 780);
const twelveCache = new Map<string, { at: number; hours: number; bars: HBar[] }>();
const TWELVE_TTL = 55 * 60_000;

export const twelveConfigured = () => Boolean(process.env.TWELVE_DATA_API_KEY?.trim());

async function twelve(symbol: string, hours: number): Promise<HBar[]> {
  const key = process.env.TWELVE_DATA_API_KEY?.trim();
  if (!key) throw new Error("TWELVE_DATA_API_KEY not set");
  const cached = twelveCache.get(symbol);
  if (cached && Date.now() - cached.at < TWELVE_TTL && cached.hours >= hours) return cached.bars;
  // Wait for a credit (free plan: 8 a minute). Check-and-spend has no await between, so parallel callers queue fairly.
  for (let tries = 0; ; tries++) {
    const wait = budget.waitFor(1, Date.now());
    if (wait < 0) {
      if (cached) return cached.bars;
      throw new Error("Twelve Data daily credit cap reached");
    }
    if (wait === 0) break;
    if (tries > 4) throw new Error("Twelve Data rate limit: still busy");
    await sleep(Math.min(wait, 65_000));
  }
  budget.spend(1, Date.now());
  const size = Math.min(5000, Math.max(hours, cached?.hours ?? 0, 48));
  const url = `https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(symbol)}&interval=1h&outputsize=${size}&timezone=UTC&apikey=${encodeURIComponent(key)}`;
  try {
    const bars = parseTwelve(await getJson(url));
    if (bars.length < 5) throw new Error(`Twelve Data ${symbol}: only ${bars.length} bars`);
    twelveCache.set(symbol, { at: Date.now(), hours: size, bars });
    return bars;
  } catch (err) {
    if (cached) return cached.bars;
    throw err;
  }
}

// ── Coinbase (crypto, no key) ───────────────────────────────────────────────

async function coinbase(product: string, hours: number): Promise<HBar[]> {
  const end = Math.floor(Date.now() / HOUR) * HOUR;
  const chunks: Array<Promise<HBar[]>> = [];
  for (let to = end; to > end - hours * HOUR; to -= 300 * HOUR) {
    const from = Math.max(end - hours * HOUR, to - 300 * HOUR);
    const url = `https://api.exchange.coinbase.com/products/${product}/candles?granularity=3600&start=${new Date(from).toISOString()}&end=${new Date(to).toISOString()}`;
    chunks.push(getJson(url).then(parseCoinbase));
  }
  const all = (await Promise.all(chunks)).flat();
  const dedup = new Map(all.map((b) => [b.t, b]));
  return [...dedup.values()].sort((a, b) => a.t - b.t);
}

// ── Levels: CBOE delayed quotes, then Nasdaq ────────────────────────────────

const levelCache = new Map<string, { at: number; v: number; src: string }>();

async function liveLevel(which: "NDX" | "SPX" | "DJI" | "VIX"): Promise<{ v: number; src: string } | null> {
  const c = levelCache.get(which);
  if (c && Date.now() - c.at < 5 * 60_000) return c;
  const cboe = { NDX: ["_NDX", 1], SPX: ["_SPX", 1], DJI: ["_DJX", 100], VIX: ["_VIX", 1] } as const;
  const [cboeSym, mult] = cboe[which];
  try {
    const v = parseCboeQuote(await getJson(`https://cdn.cboe.com/api/global/delayed_quotes/quotes/${cboeSym}.json`));
    if (v) {
      const r = { at: Date.now(), v: v * mult, src: "CBOE" };
      levelCache.set(which, r);
      return r;
    }
  } catch {
    // try Nasdaq
  }
  const nasdaq = { NDX: "NDX", SPX: "SPX", DJI: "DJIA", VIX: "VIX" } as const;
  try {
    const v = parseNasdaqQuote(
      await getJson(`https://api.nasdaq.com/api/quote/${nasdaq[which]}/info?assetclass=index`, {
        Origin: "https://www.nasdaq.com",
        Referer: "https://www.nasdaq.com/",
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
      }),
    );
    if (v) {
      const r = { at: Date.now(), v, src: "Nasdaq" };
      levelCache.set(which, r);
      return r;
    }
  } catch {
    // no level
  }
  return c ?? null;
}

// ── Treasury (10-year yield, no key) ────────────────────────────────────────

let treasuryCache: { at: number; days: Array<{ t: number; y10: number }> } | null = null;

/** Latest official 10-year yield (daily), for anchoring the intraday series. */
async function treasuryAnchor(): Promise<{ t: number; y10: number }> {
  await treasury10y(10);
  const last = treasuryCache?.days.at(-1);
  if (!last) throw new Error("Treasury: no rows");
  // Treasury rates are end-of-day: anchor at 17:00 New York (~21:00 UTC) of that date.
  return { t: last.t + 21 * HOUR, y10: last.y10 };
}

async function treasury10y(days: number): Promise<HBar[]> {
  if (!treasuryCache || Date.now() - treasuryCache.at > 3 * HOUR) {
    const now = new Date();
    const years = [now.getUTCFullYear()];
    if (days > 25 || now.getUTCMonth() === 0) years.unshift(now.getUTCFullYear() - 1);
    if (days > 400) years.unshift(now.getUTCFullYear() - 2);
    const all: Array<{ t: number; y10: number }> = [];
    for (const y of years) {
      const url = `https://home.treasury.gov/resource-center/data-chart-center/interest-rates/daily-treasury-rates.csv/${y}/all?type=daily_treasury_yield_curve&field_tdr_date_value=${y}&page&_format=csv`;
      const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(15_000) });
      if (!res.ok) throw new Error(`Treasury ${y} → HTTP ${res.status}`);
      all.push(...parseTreasuryCsv(await res.text()));
    }
    if (!all.length) throw new Error("Treasury: no rows");
    treasuryCache = { at: Date.now(), days: all.sort((a, b) => a.t - b.t) };
  }
  const from = Date.now() - (days + 7) * 24 * HOUR;
  return dailyToHourly(
    treasuryCache.days.filter((d) => d.t >= from).map((d) => ({ t: d.t, v: d.y10 })),
    Date.now(),
  );
}

// ── CBOE VIX history (daily, no key) + live level ──────────────────────────

let vixHistCache: { at: number; days: Array<{ t: number; v: number }> } | null = null;

/** Hourly VIX: CBOE's daily closes, with the current hour set to CBOE's live (15-min delayed) level. */
async function cboeVix(days: number): Promise<{ bars: HBar[]; source: string }> {
  if (!vixHistCache || Date.now() - vixHistCache.at > 6 * HOUR) {
    const res = await fetch("https://cdn.cboe.com/api/global/us_indices/daily_prices/VIX_History.csv", { headers: UA, signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`CBOE VIX history → HTTP ${res.status}`);
    const rows = parseCboeVixHistory(await res.text());
    if (rows.length < 10) throw new Error("CBOE VIX history: no rows");
    vixHistCache = { at: Date.now(), days: rows };
  }
  const from = Date.now() - (days + 7) * 24 * HOUR;
  const bars = dailyToHourly(vixHistCache.days.filter((d) => d.t >= from), Date.now());
  const lvl = await liveLevel("VIX");
  if (lvl && bars.length) {
    const hourStart = Math.floor(Date.now() / HOUR) * HOUR;
    const last = bars[bars.length - 1]!;
    if (last.t < hourStart) bars.push({ t: hourStart, o: last.c, h: Math.max(last.c, lvl.v), l: Math.min(last.c, lvl.v), c: lvl.v });
    else bars[bars.length - 1] = { ...last, c: lvl.v, h: Math.max(last.h, lvl.v), l: Math.min(last.l, lvl.v) };
  }
  return { bars, source: `CBOE VIX daily history${lvl ? ` + live level (${lvl.src})` : ""}` };
}

// ── Yahoo (last resort) ─────────────────────────────────────────────────────

async function yahoo(symbol: string, days: number): Promise<HBar[]> {
  const range = days <= 5 ? "5d" : days <= 10 ? "10d" : days <= 30 ? "1mo" : days <= 60 ? "60d" : days <= 365 ? "1y" : "2y";
  const raw = await fetchYahooHourlyBars(symbol, range);
  return raw
    .map((b) => ({ t: Date.parse(b.date), o: b.open, h: b.high, l: b.low, c: b.close }))
    .filter((b) => Number.isFinite(b.t) && b.c > 0);
}

// ── Chains ──────────────────────────────────────────────────────────────────

type Step = { name: string; run: (hours: number, days: number) => Promise<HBar[] | { bars: HBar[]; source: string }> };

const etfScaled = (etf: string, idx: "NDX" | "SPX" | "DJI", approxRatio: number): Step => ({
  name: `${etf} scaled to ${idx}`,
  run: async (hours) => {
    const bars = await twelve(etf, hours);
    const lvl = await liveLevel(idx);
    return lvl
      ? { bars: scaleBars(bars, lvl.v), source: `Twelve Data ${etf} scaled to ${idx} (${lvl.src})` }
      : { bars: bars.map((b) => ({ t: b.t, o: b.o * approxRatio, h: b.h * approxRatio, l: b.l * approxRatio, c: b.c * approxRatio })), source: `Twelve Data ${etf} ×${approxRatio} (approx. ${idx})` };
  },
});

const td = (symbol: string): Step => ({ name: `Twelve Data ${symbol}`, run: (hours) => twelve(symbol, hours) });
/** OANDA first: real-time candles without Twelve Data's 8-a-minute budget. */
const oa = (instrument: string): Step => ({
  name: `OANDA ${instrument}`,
  run: async (hours) => {
    if (!oandaConfigured()) throw new Error("OANDA_API_TOKEN not set");
    return { bars: await oandaHourly(instrument, hours), source: `OANDA ${instrument} (real time)` };
  },
});
const cb = (product: string): Step => ({ name: `Coinbase ${product}`, run: (hours) => coinbase(product, hours) });
const yh = (symbol: string): Step => ({ name: `Yahoo ${symbol}`, run: (_h, days) => yahoo(symbol, days) });

const CHAINS: Record<SeriesKey, Step[]> = {
  XAUUSD: [oa("XAU_USD"), td("XAU/USD"), yh("GC=F")],
  XAGUSD: [oa("XAG_USD"), td("XAG/USD"), yh("SI=F")],
  GBPJPY: [oa("GBP_JPY"), td("GBP/JPY"), yh("GBPJPY=X")],
  USDJPY: [oa("USD_JPY"), td("USD/JPY"), yh("JPY=X")],
  EURUSD: [oa("EUR_USD"), td("EUR/USD"), yh("EURUSD=X")],
  GBPUSD: [oa("GBP_USD"), td("GBP/USD"), yh("GBPUSD=X")],
  AUDUSD: [oa("AUD_USD"), td("AUD/USD"), yh("AUDUSD=X")],
  USDCAD: [oa("USD_CAD"), td("USD/CAD"), yh("CAD=X")],
  USDCHF: [oa("USD_CHF"), td("USD/CHF"), yh("CHF=X")],
  NZDUSD: [oa("NZD_USD"), td("NZD/USD"), yh("NZDUSD=X")],
  NAS100: [oa("NAS100_USD"), etfScaled("QQQ", "NDX", 41.0), yh("NQ=F")],
  SPX500: [oa("SPX500_USD"), etfScaled("SPY", "SPX", 10.03), yh("ES=F")],
  US30: [oa("US30_USD"), etfScaled("DIA", "DJI", 100.2), yh("YM=F")],
  BTCUSD: [cb("BTC-USD"), td("BTC/USD"), yh("BTC-USD")],
  ETHUSD: [cb("ETH-USD"), td("ETH/USD"), yh("ETH-USD")],
  SOLUSD: [cb("SOL-USD"), td("SOL/USD"), yh("SOL-USD")],
  VIX: [
    {
      name: "VIXY scaled to VIX",
      run: async (hours) => {
        const lvl = await liveLevel("VIX");
        if (!lvl) throw new Error("no live VIX level");
        const bars = scaleBars(await twelve("VIXY", hours), lvl.v);
        // Twelve Data's hourly cache can lag; the CBOE level (15-min delayed) is the current bar.
        const hourStart = Math.floor(Date.now() / HOUR) * HOUR;
        const last = bars.at(-1);
        if (last && last.t < hourStart) bars.push({ t: hourStart, o: last.c, h: Math.max(last.c, lvl.v), l: Math.min(last.c, lvl.v), c: lvl.v });
        else if (last) bars[bars.length - 1] = { ...last, c: lvl.v, h: Math.max(last.h, lvl.v), l: Math.min(last.l, lvl.v) };
        return { bars, source: `Twelve Data VIXY scaled to VIX, live level from ${lvl.src}` };
      },
    },
    { name: "CBOE VIX history + live level", run: (_h, days) => cboeVix(days) },
    yh("^VIX"),
  ],
  DXY: [
    {
      name: "DXY from 6 FX pairs (OANDA)",
      run: async (hours) => {
        if (!oandaConfigured()) throw new Error("OANDA_API_TOKEN not set");
        const ins = { EURUSD: "EUR_USD", USDJPY: "USD_JPY", GBPUSD: "GBP_USD", USDCAD: "USD_CAD", USDSEK: "USD_SEK", USDCHF: "USD_CHF" } as const;
        const entries = await Promise.all((Object.keys(DXY_PAIRS) as Array<keyof typeof DXY_PAIRS>).map(async (k) => [k, await oandaHourly(ins[k], hours)] as const));
        const bars = dxyFromPairs(Object.fromEntries(entries) as Record<keyof typeof DXY_PAIRS, HBar[]>);
        if (bars.length < 5) throw new Error("DXY: pairs didn't line up");
        return { bars, source: "DXY from 6 FX pairs (OANDA, real time)" };
      },
    },
    {
      name: "DXY from 6 FX pairs (Twelve Data)",
      run: async (hours) => {
        const syms = { EURUSD: "EUR/USD", USDJPY: "USD/JPY", GBPUSD: "GBP/USD", USDCAD: "USD/CAD", USDSEK: "USD/SEK", USDCHF: "USD/CHF" } as const;
        const entries = await Promise.all((Object.keys(DXY_PAIRS) as Array<keyof typeof DXY_PAIRS>).map(async (k) => [k, await twelve(syms[k], hours)] as const));
        const bars = dxyFromPairs(Object.fromEntries(entries) as Record<keyof typeof DXY_PAIRS, HBar[]>);
        if (bars.length < 5) throw new Error("DXY: pairs didn't line up");
        return bars;
      },
    },
    yh("DX-Y.NYB"),
  ],
  US10Y: [
    {
      name: "10-year yield (Treasury anchor + OANDA T-note, real time)",
      run: async (hours) => {
        if (!oandaConfigured()) throw new Error("OANDA_API_TOKEN not set");
        const [note, anchor] = await Promise.all([oandaHourly("USB10Y_USD", hours), treasuryAnchor()]);
        return { bars: yieldFromNotePrice(note, anchor), source: "10-year yield: Treasury close + OANDA 10Y T-note intraday" };
      },
    },
    { name: "US Treasury 10-year (daily)", run: (_h, days) => treasury10y(days) },
    yh("^TNX"),
  ],
};

const status = new Map<SeriesKey, SourceStatus>();
const seriesCache = new Map<string, { at: number; result: SeriesResult }>();

/**
 * Hourly bars for a series over the last `days`, from the first source in its
 * chain that works. Cached ~10 minutes (Twelve Data's own cache is ~1 hour).
 */
export async function hourlyBars(key: SeriesKey, days: number): Promise<SeriesResult> {
  const cacheKey = `${key}:${days}`;
  const hit = seriesCache.get(cacheKey);
  // Real-time sources (OANDA) refresh every 2 minutes; the rest every 10 (Twelve Data's free budget).
  if (hit && Date.now() - hit.at < (hit.result.source.includes("OANDA") ? 2 : 10) * 60_000) return hit.result;
  const hours = Math.ceil(days * 24);
  const errors: string[] = [];
  for (const step of CHAINS[key]) {
    try {
      const out = await step.run(hours, days);
      const raw = Array.isArray(out) ? out : out.bars;
      const source = Array.isArray(out) ? step.name : out.source;
      const bars = raw.filter((b) => b.t >= Date.now() - (days + 1) * 24 * HOUR);
      if (bars.length < 5) throw new Error(`only ${bars.length} bars`);
      const prev = status.get(key);
      if (prev?.source !== source) logger.info({ key, source, bars: bars.length }, `[marketdata] ${key} ← ${source}`);
      status.set(key, { key, source, bars: bars.length, lastBarAt: bars.at(-1)!.t, fetchedAt: Date.now(), error: errors.length ? errors.join("; ") : null });
      const result = { bars, source };
      seriesCache.set(cacheKey, { at: Date.now(), result });
      return result;
    } catch (err) {
      errors.push(`${step.name}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const prev = status.get(key);
  status.set(key, { key, source: prev?.source ?? null, bars: prev?.bars ?? 0, lastBarAt: prev?.lastBarAt ?? null, fetchedAt: prev?.fetchedAt ?? null, error: errors.join("; ") });
  logger.warn({ key, errors }, `[marketdata] ${key}: every source failed`);
  if (hit) return hit.result;
  throw new Error(`${key}: ${errors.join("; ")}`);
}

/** Which source is feeding each series right now (for the admin screen). */
export function dataSources(): { series: SourceStatus[]; twelveData: { configured: boolean; creditsToday: number } } {
  return {
    series: [...status.values()].sort((a, b) => a.key.localeCompare(b.key)),
    twelveData: { configured: twelveConfigured(), creditsToday: budget.usedToday },
  };
}

/** Last price in USD per 1 JPY (for sizing GBPJPY on a USD account). */
export async function usdPerJpy(): Promise<number> {
  const { bars } = await hourlyBars("USDJPY", 3);
  const last = bars.at(-1)?.c;
  if (!last) throw new Error("No USD/JPY rate");
  return 1 / last;
}
