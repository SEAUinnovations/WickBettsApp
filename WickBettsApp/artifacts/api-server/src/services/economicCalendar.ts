import { logger } from "../lib/logger.js";
import { NASDAQ_HEADERS } from "./httpHeaders.js";
import { FOMC_DATES, scheduledEvents } from "./marketEvents.js";

/**
 * "Big news day" awareness for the auto-signal scanner's star flag: does this
 * trade's window (today through expiration, or a fixed holding window for
 * spot trades) cross a major macro event that could whipsaw the setup?
 *
 * Two tiers:
 *   1. Macro events — FOMC, CPI, jobs, PCE, GDP, PPI, retail sales — from the
 *      official agency schedules in marketEvents.ts. Same for every symbol.
 *   2. That specific company's next earnings date — fetched best-effort from
 *      Nasdaq's calendar API; failure here is silently non-fatal, it just
 *      means the star only reflects macro events for that symbol.
 */

/** FOMC statement days (YYYY-MM-DD) — official schedule, see marketEvents.ts. */
export const FOMC_DECISION_DATES: readonly string[] = FOMC_DATES;

function fomcDatesForRange(start: Date, end: Date): Date[] {
  return FOMC_DATES.map((iso) => new Date(`${iso}T00:00:00Z`)).filter((d) => d >= start && d <= end);
}

/**
 * Synchronous (no network) check for whether a Fed rate decision falls
 * inside [start, end]. Exported so the scanner can use it as a ranking
 * factor — not just the "keep in mind" star — for every candidate during
 * selection without an extra async round trip per symbol (FOMC dates are
 * the same for every symbol, unlike earnings).
 */
export function fomcWithinRange(start: Date, end: Date): boolean {
  return fomcDatesForRange(start, end).length > 0;
}

interface EarningsLookupResult {
  date: Date | null;
}

const earningsCache = new Map<string, { result: EarningsLookupResult; fetchedAt: number }>();
const EARNINGS_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

/** Best-effort next-earnings-date lookup. Returns null on any failure. */
export async function fetchNextEarningsDate(symbol: string): Promise<Date | null> {
  const cached = earningsCache.get(symbol);
  if (cached && Date.now() - cached.fetchedAt < EARNINGS_CACHE_TTL_MS) {
    return cached.result.date;
  }
  try {
    const url = `https://api.nasdaq.com/api/company/${encodeURIComponent(symbol)}/earnings-forecast`;
    const res = await fetch(url, { headers: NASDAQ_HEADERS, signal: AbortSignal.timeout(6000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = (await res.json()) as {
      data?: { earningsForecastValues?: unknown; earningsDate?: { nextReportDate?: string } };
    };
    const raw = json?.data?.earningsDate?.nextReportDate;
    const date = raw ? new Date(raw) : null;
    const result: EarningsLookupResult = { date: date && !isNaN(date.getTime()) ? date : null };
    earningsCache.set(symbol, { result, fetchedAt: Date.now() });
    return result.date;
  } catch (err) {
    logger.debug({ err, symbol }, "Earnings date lookup failed — proceeding without it");
    earningsCache.set(symbol, { result: { date: null }, fetchedAt: Date.now() });
    return null;
  }
}

export interface NewsAlertResult {
  flagged: boolean;
  note: string | null;
}

/**
 * Checks whether any major macro event or (for stocks) the symbol's own
 * earnings date falls within [start, end] — the trade's expected holding
 * window. Used to set the "keep in mind" star on auto-generated signals.
 */
export async function getNewsAlert(
  symbol: string,
  market: "Stocks" | "Crypto",
  start: Date,
  end: Date,
): Promise<NewsAlertResult> {
  const events: string[] = [];

  for (const d of fomcDatesForRange(start, end)) {
    events.push(`FOMC rate decision ${formatShort(d)}`);
  }
  // Macro data releases move rates/yields, which spill into crypto too, but
  // matter most for equities — only surface CPI/NFP noise for stock signals.
  if (market === "Stocks") {
    // Official US release schedule (CPI, jobs, PCE, GDP, PPI, retail sales),
    // with estimates only where agencies haven't published dates yet.
    for (const e of scheduledEvents(start.getTime(), end.getTime() + 86_400_000)) {
      if (e.scope !== "all" || e.impact !== "high" || e.name.startsWith("FOMC")) continue;
      events.push(`${e.name} ${formatShort(new Date(e.at))}`);
    }
    const earningsDate = await fetchNextEarningsDate(symbol);
    if (earningsDate && earningsDate >= start && earningsDate <= end) {
      events.push(`${symbol} earnings ${formatShort(earningsDate)}`);
    }
  }

  if (events.length === 0) return { flagged: false, note: null };
  return { flagged: true, note: `Falls near: ${events.join(", ")}` };
}

function formatShort(d: Date): string {
  return d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}
