// The options bots' own watchlist: wider than GenesisFX's CFD symbols. Banks:
// the Dow's financials (JPM, GS, AXP, V, TRV) plus BAC, WFC, MS and C;
// industrials: the Dow's (CAT, HON, MMM, BA). The
// market analyst's sector scan looks over these for swing option ideas, and
// the 0DTE lab runs a lane on each (on the days the ticker has an expiry).

export const OPTIONS_WATCHLIST = {
  index: ["SPY", "QQQ"],
  semis: ["AMD", "ARM", "CRWV", "INTC", "MRVL", "MU", "NVDA", "SMCI", "SNDK", "SOXL", "TSM"],
  cyber: ["ACN", "CRWD", "DDOG", "NET", "OKTA", "PANW", "SNOW"],
  banks: ["JPM", "GS", "BAC", "WFC", "MS", "C", "AXP", "V", "TRV"],
  industrials: ["CAT", "HON", "MMM", "BA"],
  bigtech: ["AAPL", "ADBE", "ASTS", "AVGO", "CRM", "IBM", "MDB", "META", "MSFT", "MSTR", "NBIS", "NDAQ", "NFLX", "NOW", "ORCL", "PLTR", "RBLX", "RKLB", "RKT", "SPOT", "SYM", "T", "TKO", "TMUS", "TSLA", "TTWO", "WMT"],
} as const;

export type WatchGroup = keyof typeof OPTIONS_WATCHLIST;
export const WATCH_GROUP_LABEL: Record<WatchGroup, string> = { index: "SPY / QQQ", semis: "Semiconductors", cyber: "Cybersecurity", banks: "Banks & Dow financials", industrials: "Dow industrials", bigtech: "Big tech" };

/** Extra tickers from Railway (comma-separated), counted as big tech. */
function extra(): string[] {
  return (process.env.OPTIONS_WATCHLIST_EXTRA ?? "").split(",").map((t) => t.trim().toUpperCase()).filter((t) => /^[A-Z]{1,6}$/.test(t));
}

export function watchlist(): string[] {
  return [...new Set([...Object.values(OPTIONS_WATCHLIST).flat(), ...extra()])];
}

export function groupOf(ticker: string): WatchGroup {
  for (const [g, list] of Object.entries(OPTIONS_WATCHLIST) as Array<[WatchGroup, readonly string[]]>) if (list.includes(ticker)) return g;
  return "bigtech";
}

/** Tickers with options expiring every trading day; the rest expire weekly (Fridays). */
export function dailyExpiry(ticker: string): boolean {
  const daily = new Set(["SPY", "QQQ", "IWM", ...(process.env.ALPACA_LAB_DAILY ?? "").split(",").map((t) => t.trim().toUpperCase())]);
  return daily.has(ticker);
}

/** Is `date` (YYYY-MM-DD) an expiry day for this ticker's nearest options? */
export function isExpiryDay(ticker: string, date: string): boolean {
  if (dailyExpiry(ticker)) return true;
  return new Date(`${date}T12:00:00Z`).getUTCDay() === 5;
}

/** Strike spacing to try near the money, by share price. */
export function strikeStep(price: number): number {
  return price < 30 ? 0.5 : price < 150 ? 1 : price < 400 ? 2.5 : 5;
}
