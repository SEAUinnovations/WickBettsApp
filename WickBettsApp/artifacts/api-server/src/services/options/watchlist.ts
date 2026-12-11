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

/**
 * Names in the same sectors that aren't on the watchlist: liquid optionable
 * stocks and ETFs, leaning to lower share prices, whose options a small
 * account can usually buy. The affordability scan (options/affordability.ts)
 * prices them live next to the watchlist; any that turn out to have no
 * options data are simply left out of the results.
 */
export const SECTOR_CANDIDATES: Record<WatchGroup, readonly string[]> = {
  index: ["IWM", "TQQQ", "XLF", "XLE", "KRE", "GDX", "SLV", "TLT", "EEM", "SQQQ"],
  semis: ["ON", "MCHP", "GFS", "AMAT", "LRCX", "QCOM", "TXN", "SOXS", "WOLF"],
  cyber: ["S", "FTNT", "ZS", "GEN", "TENB", "CHKP"],
  banks: ["SOFI", "HOOD", "PYPL", "SCHW", "USB", "KEY", "ALLY", "COF", "NU", "AFRM"],
  industrials: ["F", "GM", "GE", "DAL", "UAL", "AAL", "CSX", "UBER"],
  bigtech: ["AMZN", "GOOGL", "SHOP", "SNAP", "PINS", "LYFT", "COIN", "RIVN", "SOUN", "IONQ", "HIMS", "INTU", "DIS", "BABA"],
};

export type WatchGroup = keyof typeof OPTIONS_WATCHLIST;
export const WATCH_GROUP_LABEL: Record<WatchGroup, string> = { index: "SPY / QQQ", semis: "Semiconductors", cyber: "Cybersecurity", banks: "Banks & Dow financials", industrials: "Dow industrials", bigtech: "Big tech" };

/** Extra tickers from Railway (comma-separated), counted as big tech. */
function extra(): string[] {
  return (process.env.OPTIONS_WATCHLIST_EXTRA ?? "").split(",").map((t) => t.trim().toUpperCase()).filter((t) => /^[A-Z]{1,6}$/.test(t));
}

/** The built-in list (groups above plus OPTIONS_WATCHLIST_EXTRA). */
export function defaultWatchlist(): string[] {
  return [...new Set([...Object.values(OPTIONS_WATCHLIST).flat(), ...extra()])];
}

/** The admin's pick from the app's "Bot watchlist" step (bot_watchlists row "options"); null = built-in list. */
let chosen: string[] | null = null;

export const TICKER_RE = /^[A-Z]{1,6}$/;

/** Cleans a pasted / picked list: upper case, valid tickers, no repeats, at most 80. */
export function cleanTickers(raw: unknown): string[] {
  const arr = Array.isArray(raw) ? raw : [];
  return [...new Set(arr.map((t) => String(t).trim().toUpperCase()).filter((t) => TICKER_RE.test(t)))].slice(0, 80);
}

export function setChosenWatchlist(tickers: string[] | null): void {
  chosen = tickers && tickers.length ? cleanTickers(tickers) : null;
}

/** Whether the list in use is the admin's own pick. */
export const watchlistIsCustom = () => chosen !== null;

/** Tickers the options bots trade: the admin's pick if there is one, else the built-in list. */
export function watchlist(): string[] {
  return chosen ?? defaultWatchlist();
}

export function groupOf(ticker: string): WatchGroup {
  for (const [g, list] of Object.entries(OPTIONS_WATCHLIST) as Array<[WatchGroup, readonly string[]]>) if (list.includes(ticker)) return g;
  return "bigtech";
}

/** Tickers with options expiring every trading day; the rest expire weekly (Fridays). */
export function dailyExpiry(ticker: string): boolean {
  const daily = new Set(["SPX", "SPY", "QQQ", "IWM", ...(process.env.ALPACA_LAB_DAILY ?? "").split(",").map((t) => t.trim().toUpperCase())]);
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

// ── Expiries ───────────────────────────────────────────────────────────────

const addDays = (date: string, n: number) => {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const dow = (date: string) => new Date(`${date}T12:00:00Z`).getUTCDay();

/** Next expiry strictly after `date` (day trades: 1–7 days out). */
export function nextExpiry(ticker: string, date: string): string {
  let d = addDays(date, 1);
  if (dailyExpiry(ticker)) {
    while (dow(d) === 0 || dow(d) === 6) d = addDays(d, 1);
    return d;
  }
  while (dow(d) !== 5) d = addDays(d, 1);
  return d;
}

/** Third Friday of the month (standard monthly expiry). */
export function thirdFriday(year: number, month1: number): string {
  const first = new Date(Date.UTC(year, month1 - 1, 1, 12));
  const offset = (5 - first.getUTCDay() + 7) % 7;
  return new Date(Date.UTC(year, month1 - 1, 1 + offset + 14, 12)).toISOString().slice(0, 10);
}

/** Swing contracts: the first monthly expiry at least `minDays` calendar days out. */
export function swingExpiry(date: string, minDays = 21): string {
  const d = new Date(`${date}T12:00:00Z`);
  for (let k = 0; k < 4; k++) {
    const m = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + k, 1));
    const tf = thirdFriday(m.getUTCFullYear(), m.getUTCMonth() + 1);
    if ((Date.parse(`${tf}T12:00:00Z`) - d.getTime()) / 86_400_000 >= minDays) return tf;
  }
  return thirdFriday(d.getUTCFullYear(), d.getUTCMonth() + 3);
}

export function calendarDaysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T12:00:00Z`) - Date.parse(`${a}T12:00:00Z`)) / 86_400_000);
}
