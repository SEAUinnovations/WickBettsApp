// Market board: an S&P-style heatmap of the whole US market by sector (tiles
// sized by market cap, coloured by today's % change), the main indexes, and the
// options watchlist groups (semis, cyber, banks, Dow industrials, big tech).
//
// One Nasdaq screener request returns price, % change, market cap and sector
// for every US-listed stock (NASDAQ, NYSE and AMEX); indexes come from Yahoo.
// Cached for 2 minutes. buildBoard() is pure and tested.

import { NASDAQ_HEADERS, YAHOO_HEADERS } from "./httpHeaders.js";
import { YAHOO_HOSTS } from "./intradayData.js";
import { OPTIONS_WATCHLIST, WATCH_GROUP_LABEL, groupOf, watchlist, type WatchGroup } from "./options/watchlist.js";

export interface ScreenRow {
  symbol: string;
  name: string;
  price: number;
  pct: number;
  marketCap: number;
  sector: string | null;
  country: string | null;
}

const num = (v: unknown): number => {
  const n = Number(String(v ?? "").replace(/[$,%\s]/g, ""));
  return Number.isFinite(n) ? n : NaN;
};

export function parseScreener(json: any): ScreenRow[] {
  const rows: Array<Record<string, string>> = json?.data?.rows ?? json?.data?.table?.rows ?? [];
  return rows
    .map((r) => ({
      symbol: String(r.symbol ?? "").trim().toUpperCase().replace("/", "-"),
      name: String(r.name ?? "").trim(),
      price: num(r.lastsale),
      pct: num(r.pctchange),
      marketCap: num(r.marketCap),
      sector: (r.sector ?? "").trim() || null,
      country: (r.country ?? "").trim() || null,
    }))
    .filter((r) => r.symbol && Number.isFinite(r.price) && Number.isFinite(r.marketCap) && r.marketCap > 0);
}

/** Nasdaq's sector names → the heatmap's. */
const SECTOR_LABEL: Record<string, string> = {
  Technology: "Technology",
  "Health Care": "Healthcare",
  Finance: "Financial",
  "Consumer Discretionary": "Consumer Cyclical",
  "Consumer Staples": "Consumer Defensive",
  Industrials: "Industrials",
  Energy: "Energy",
  Utilities: "Utilities",
  "Real Estate": "Real Estate",
  "Basic Materials": "Basic Materials",
  Telecommunications: "Communication",
};

export interface BoardStock {
  s: string;
  name: string;
  cap: number;
  pct: number;
  price: number;
  /** Options watchlist group, if it's on the list. */
  watch: WatchGroup | null;
}

export interface Board {
  at: number;
  source: string;
  indexes: Array<{ s: string; label: string; price: number; pct: number }>;
  sectors: Array<{ name: string; cap: number; pct: number; stocks: BoardStock[] }>;
  groups: Array<{ id: WatchGroup; label: string; pct: number | null; stocks: Array<{ s: string; pct: number; price: number }>; leader: string | null; laggard: string | null }>;
  breadth: { up: number; down: number };
  note: string | null;
}

export const BOARD = { perSector: 16, minCap: 15e9 } as const;

/** The board from screener rows: the biggest US names per sector plus every watchlist ticker. Pure. */
export function buildBoard(rows: ScreenRow[], indexes: Board["indexes"], at = Date.now()): Board {
  const watch = new Set(watchlist());
  const bySym = new Map(rows.map((r) => [r.symbol, r]));
  const bySector = new Map<string, ScreenRow[]>();
  for (const r of rows) {
    const label = r.sector ? SECTOR_LABEL[r.sector] : undefined;
    if (!label || !Number.isFinite(r.pct)) continue;
    const us = !r.country || r.country === "United States";
    if (!watch.has(r.symbol) && (!us || r.marketCap < BOARD.minCap)) continue;
    (bySector.get(label) ?? bySector.set(label, []).get(label)!).push(r);
  }
  const sectors = [...bySector.entries()]
    .map(([name, list]) => {
      const sorted = [...list].sort((a, b) => b.marketCap - a.marketCap);
      const keep = [...sorted.slice(0, BOARD.perSector), ...sorted.slice(BOARD.perSector).filter((r) => watch.has(r.symbol))];
      const cap = keep.reduce((a, r) => a + r.marketCap, 0);
      const pct = cap > 0 ? keep.reduce((a, r) => a + r.pct * r.marketCap, 0) / cap : 0;
      return {
        name,
        cap,
        pct: Math.round(pct * 100) / 100,
        stocks: keep.map((r) => ({ s: r.symbol, name: r.name, cap: r.marketCap, pct: r.pct, price: r.price, watch: watch.has(r.symbol) ? groupOf(r.symbol) : null })),
      };
    })
    .filter((s) => s.stocks.length)
    .sort((a, b) => b.cap - a.cap);
  const groups = (Object.keys(OPTIONS_WATCHLIST) as WatchGroup[]).map((id) => {
    const members = (OPTIONS_WATCHLIST[id] as readonly string[]).map((s) => bySym.get(s)).filter((r): r is ScreenRow => !!r && Number.isFinite(r.pct));
    const sorted = [...members].sort((a, b) => b.pct - a.pct);
    return {
      id,
      label: WATCH_GROUP_LABEL[id],
      pct: members.length ? Math.round((members.reduce((a, r) => a + r.pct, 0) / members.length) * 100) / 100 : null,
      stocks: sorted.map((r) => ({ s: r.symbol, pct: r.pct, price: r.price })),
      leader: sorted[0]?.symbol ?? null,
      laggard: sorted[sorted.length - 1]?.symbol ?? null,
    };
  });
  const all = sectors.flatMap((s) => s.stocks);
  return { at, source: "Nasdaq screener (all US listings)", indexes, sectors, groups, breadth: { up: all.filter((s) => s.pct > 0).length, down: all.filter((s) => s.pct < 0).length }, note: null };
}

const INDEXES: Array<{ s: string; label: string }> = [
  { s: "^GSPC", label: "S&P 500" },
  { s: "^IXIC", label: "Nasdaq" },
  { s: "^DJI", label: "Dow" },
  { s: "^RUT", label: "Russell 2000" },
  { s: "^VIX", label: "VIX" },
];

async function yahooQuote(symbol: string): Promise<{ price: number; pct: number } | null> {
  for (const host of YAHOO_HOSTS) {
    try {
      const res = await fetch(`https://${host}/v8/finance/chart/${encodeURIComponent(symbol)}?range=1d&interval=5m`, { headers: YAHOO_HEADERS, signal: AbortSignal.timeout(10_000) });
      if (!res.ok) continue;
      const m = ((await res.json()) as any)?.chart?.result?.[0]?.meta;
      const price = Number(m?.regularMarketPrice);
      const prev = Number(m?.chartPreviousClose ?? m?.previousClose);
      if (price > 0 && prev > 0) return { price, pct: ((price - prev) / prev) * 100 };
    } catch {
      /* next host */
    }
  }
  return null;
}

let cache: Board | null = null;
let inflight: Promise<Board> | null = null;
const TTL_MS = 120_000;

export async function marketBoard(): Promise<Board> {
  if (cache && Date.now() - cache.at < TTL_MS) return cache;
  if (inflight) return inflight;
  inflight = (async () => {
    const [screen, idx] = await Promise.all([
      fetch("https://api.nasdaq.com/api/screener/stocks?tableonly=true&limit=10000&download=true", { headers: NASDAQ_HEADERS, signal: AbortSignal.timeout(25_000) })
        .then(async (r) => (r.ok ? parseScreener(await r.json()) : Promise.reject(new Error(`Nasdaq screener HTTP ${r.status}`))))
        .catch((err) => (cache ? null : Promise.reject(err))),
      Promise.all(INDEXES.map(async (i) => ({ ...i, q: await yahooQuote(i.s) }))),
    ]);
    const indexes = idx.filter((i) => i.q).map((i) => ({ s: i.s, label: i.label, price: i.q!.price, pct: Math.round(i.q!.pct * 100) / 100 }));
    if (!screen) {
      // Screener failed this time: keep the last board, refresh the indexes.
      return { ...cache!, indexes: indexes.length ? indexes : cache!.indexes, note: "Stock data from the previous refresh (screener unavailable just now)" };
    }
    return buildBoard(screen, indexes);
  })();
  try {
    cache = await inflight;
    return cache;
  } finally {
    inflight = null;
  }
}
