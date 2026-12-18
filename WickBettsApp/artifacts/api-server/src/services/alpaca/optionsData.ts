// Data the options lab's event and volatility checks need (eventRules.ts): next earnings date
// (the Nasdaq lookup the futures context already uses), cash dividends (Alpaca corporate
// actions), and a daily at-the-money IV reading per ticker for IV rank (option_iv_daily).
// Every lookup is best effort and cached: a missing source never blocks a trade, it only
// leaves that check out (recorded on the trade as "unknown").

import { desc, eq } from "drizzle-orm";
import { db, optionIvDailyTable, type OptionIvDaily } from "../../lib/db.js";
import { logger } from "../../lib/logger.js";
import { fetchNextEarningsDate } from "../economicCalendar.js";
import * as alpaca from "./client.js";
import { atmIv, ivStats, type IvStats } from "./eventRules.js";
import { nyDate } from "../robinhood/zeroDte.js";
import { swingExpiry } from "../options/watchlist.js";

/** Index products and ETFs: no earnings of their own. */
const NO_EARNINGS = new Set(["SPX", "SPY", "QQQ", "IWM", "DIA", "XLF", "XLK", "XLE", "SMH", "SOXX", "TLT", "GLD", "SLV", "XBI", "ARKK", "KRE", "HYG", "EEM", "EFA", "VXX", "UVXY"]);

const iso = (d: Date) => d.toISOString().slice(0, 10);

/** Next earnings date (YYYY-MM-DD) or null (none, an ETF, or the lookup failed). Cached a day upstream. */
export async function nextEarnings(ticker: string): Promise<string | null> {
  if (NO_EARNINGS.has(ticker)) return null;
  const d = await fetchNextEarningsDate(ticker).catch(() => null);
  return d ? iso(d) : null;
}

const divCache = new Map<string, { at: number; rows: Array<{ exDate: string; amount: number }> }>();
/** Cash dividends going ex in the next 45 days. Cached 12 hours. */
export async function upcomingDividends(ticker: string, now = Date.now()): Promise<Array<{ exDate: string; amount: number }>> {
  if (ticker === "SPX") return [];
  const hit = divCache.get(ticker);
  if (hit && now - hit.at < 12 * 3_600_000) return hit.rows;
  const rows = await alpaca.cashDividends(ticker, iso(new Date(now)), iso(new Date(now + 45 * 86_400_000))).catch(() => []);
  divCache.set(ticker, { at: now, rows });
  if (divCache.size > 300) divCache.delete(divCache.keys().next().value!);
  return rows;
}

const ivHistCache = new Map<string, { at: number; rows: Array<{ day: string; iv: number }> }>();
const ivNowCache = new Map<string, { at: number; iv: number | null }>();

/**
 * IV rank / percentile of a ticker's 30-day ATM IV right now (read from the monthly chain,
 * cached 30 minutes) against its stored daily history (cached 1 hour). Like with like: the
 * traded contract's own IV (a 0DTE's, say) isn't on the same scale as the history.
 */
export async function ivStatsFor(ticker: string, spot: number, now = Date.now()): Promise<IvStats | null> {
  if (ticker === "SPX" || !(spot > 0)) return null;
  let cur = ivNowCache.get(ticker);
  if (!cur || now - cur.at > 30 * 60_000) {
    const ch = await alpaca.chain(ticker, swingExpiry(nyDate(now))).catch(() => [] as alpaca.ChainQuote[]);
    cur = { at: now, iv: atmIv(ch, spot) };
    ivNowCache.set(ticker, cur);
    if (ivNowCache.size > 300) ivNowCache.delete(ivNowCache.keys().next().value!);
  }
  if (cur.iv === null) return null;
  let hit = ivHistCache.get(ticker);
  if (!hit || now - hit.at > 3_600_000) {
    const rows = (await db.select().from(optionIvDailyTable).where(eq(optionIvDailyTable.ticker, ticker)).orderBy(desc(optionIvDailyTable.day)).limit(260).catch(() => [])) as OptionIvDaily[];
    hit = { at: now, rows: rows.filter((r) => r.day < nyDate(now)).map((r) => ({ day: r.day, iv: r.iv })) };
    ivHistCache.set(ticker, hit);
  }
  return ivStats(hit.rows, cur.iv);
}

/**
 * Today's ATM IV (contracts ~30 days out, the monthly a swing would use) for each ticker,
 * stored once per day. Runs near the close; a ticker without a chain is skipped.
 */
export async function snapshotIv(tickers: string[], now = Date.now()): Promise<{ saved: number; failed: string[] }> {
  const day = nyDate(now);
  const expiry = swingExpiry(day);
  const list = tickers.filter((t) => t !== "SPX");
  const snaps = await alpaca.stockSnapshots(list).catch(() => ({}) as Record<string, { price: number }>);
  let saved = 0;
  const failed: string[] = [];
  for (const t of list) {
    const spot = snaps[t]?.price;
    if (!(spot && spot > 0)) {
      failed.push(t);
      continue;
    }
    const ch = await alpaca.chain(t, expiry).catch(() => [] as alpaca.ChainQuote[]);
    const iv = atmIv(ch, spot);
    if (iv === null) {
      failed.push(t);
      continue;
    }
    await db
      .insert(optionIvDailyTable)
      .values({ ticker: t, day, iv, spot, expiry, updatedAt: new Date() })
      .onConflictDoUpdate({ target: [optionIvDailyTable.ticker, optionIvDailyTable.day], set: { iv, spot, expiry, updatedAt: new Date() } });
    ivHistCache.delete(t);
    saved++;
    await new Promise((r) => setTimeout(r, 250)); // stay under the data API's rate limit
  }
  if (failed.length) logger.info(`[options-lab] IV snapshot ${day}: ${saved} saved, no reading for ${failed.join(", ")}`);
  return { saved, failed };
}
