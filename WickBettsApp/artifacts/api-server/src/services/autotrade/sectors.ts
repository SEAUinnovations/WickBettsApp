// Sector leadership and options-idea scoring. Pure (no I/O).
//
// Leadership = is a group outperforming the S&P 500 (VOO), are most of its
// members participating (breadth), and are they moving together (cohesion:
// average pairwise correlation of daily returns)? Semiconductors leading with
// high cohesion is the classic "semis are carrying the rally" signal.

import { pearson } from "./relationships.js";
import { atr, ema, rsi, type Bar } from "./strategy.js";

export const BENCHMARK = "VOO";

export interface SectorGroup {
  id: "semis" | "software" | "megacap" | "other" | "financials" | "dow" | "gold" | "sp500" | "nasdaq";
  label: string;
  /** ETF that represents the group (options ideas can use it too). */
  etf: string | null;
  members: string[];
}

/**
 * Default top 25 Nasdaq-100 names plus the ETFs the owner follows. The stock
 * lists are refreshed weekly by market cap (sectorScan.ts → rankTopByMarketCap);
 * these are the fallback. Financials, the Dow and gold are ETF-only
 * groups because few Nasdaq-100 leaders sit in those sectors.
 */
export const SECTOR_GROUPS: SectorGroup[] = [
  { id: "semis", label: "Semiconductors", etf: "SMH", members: ["NVDA", "AVGO", "AMD", "ASML", "QCOM", "TXN", "MU", "AMAT", "LRCX", "KLAC"] },
  { id: "software", label: "Software & internet", etf: null, members: ["MSFT", "GOOGL", "META", "NFLX", "ADBE", "INTU", "PLTR"] },
  { id: "megacap", label: "Mega-cap hardware & consumer", etf: null, members: ["AAPL", "AMZN", "TSLA", "CSCO"] },
  { id: "other", label: "Other Nasdaq leaders", etf: null, members: ["COST", "TMUS", "PEP", "ISRG"] },
  { id: "financials", label: "Financials", etf: "XLF", members: [] },
  { id: "dow", label: "Dow 30", etf: "DIA", members: [] },
  { id: "gold", label: "Gold", etf: "GLD", members: [] },
  { id: "nasdaq", label: "Nasdaq 100", etf: "QQQ", members: [] },
  { id: "sp500", label: "S&P 500", etf: "VOO", members: [] },
];

const STOCK_GROUP_IDS = ["semis", "software", "megacap", "other"] as const;
type StockGroupId = (typeof STOCK_GROUP_IDS)[number];

/** Fallback top-25 list, used until (or if) the weekly market-cap refresh fails. */
export const TOP25_NASDAQ = SECTOR_GROUPS.filter((g) => (STOCK_GROUP_IDS as readonly string[]).includes(g.id)).flatMap((g) => g.members);
export const ETF_UNIVERSE = ["SMH", "XLF", "VOO", "GLD", "DIA", "QQQ"];
export const ALL_TICKERS = [...TOP25_NASDAQ, ...ETF_UNIVERSE];

// ── Dynamic top 25 (weekly, by market cap) ───────────────────────────────────

const KNOWN_SEMIS = new Set(["NVDA", "AVGO", "AMD", "ASML", "QCOM", "TXN", "MU", "AMAT", "LRCX", "KLAC", "INTC", "ADI", "MRVL", "NXPI", "MCHP", "ON", "ARM", "GFS", "MPWR"]);
const KNOWN_SOFTWARE = new Set(["MSFT", "GOOGL", "GOOG", "META", "NFLX", "ADBE", "INTU", "PLTR", "CRWD", "PANW", "SNPS", "CDNS", "WDAY", "ADSK", "FTNT", "DDOG", "TEAM", "ZS", "MSTR", "APP", "SHOP", "ABNB", "DASH", "BKNG", "PYPL"]);
const KNOWN_MEGACAP = new Set(["AAPL", "AMZN", "TSLA", "CSCO", "MELI", "PDD"]);

/** Share classes of the same company: keep the first, drop the rest. */
const SHARE_CLASS_DUPES: Array<[string, string]> = [["GOOGL", "GOOG"], ["FOXA", "FOX"], ["NWSA", "NWS"]];

/** Which stock group a Nasdaq-100 name belongs in, from known names first, then Nasdaq's industry label. */
export function classifyTicker(ticker: string, industry: string | null): StockGroupId {
  if (KNOWN_SEMIS.has(ticker)) return "semis";
  if (KNOWN_SOFTWARE.has(ticker)) return "software";
  if (KNOWN_MEGACAP.has(ticker)) return "megacap";
  const ind = (industry ?? "").toLowerCase();
  if (/semiconductor/.test(ind)) return "semis";
  if (/software|internet|edp services|data processing|programming/.test(ind)) return "software";
  if (/computer manufacturing|consumer electronics|catalog|direct marketing|auto manufactur|communications equipment/.test(ind)) return "megacap";
  return "other";
}

export interface ScreenerCap {
  symbol: string;
  marketCap: number;
  industry: string | null;
}

/**
 * Top N Nasdaq-100 members by market cap, with share classes folded together.
 * Returns null if the inputs look broken (too few matches), so callers keep
 * the previous list instead of trading on a garbage universe.
 */
export function rankTopByMarketCap(members: string[], rows: ScreenerCap[], n = 25): Array<{ ticker: string; group: StockGroupId; marketCap: number }> | null {
  const memberSet = new Set(members.map((m) => m.toUpperCase().replace(".", "-")));
  const drop = new Set(SHARE_CLASS_DUPES.filter(([keep]) => memberSet.has(keep)).map(([, d]) => d));
  const ranked = rows
    .filter((r) => memberSet.has(r.symbol) && !drop.has(r.symbol) && r.marketCap > 0)
    .sort((a, b) => b.marketCap - a.marketCap)
    .slice(0, n)
    .map((r) => ({ ticker: r.symbol, group: classifyTicker(r.symbol, r.industry), marketCap: r.marketCap }));
  return ranked.length >= Math.min(n, 20) ? ranked : null;
}

/** Sector groups with the stock members replaced by a (dynamic) top list. ETF groups are unchanged. */
export function buildSectorGroups(top: Array<{ ticker: string; group: StockGroupId }>): SectorGroup[] {
  return SECTOR_GROUPS.map((g) =>
    (STOCK_GROUP_IDS as readonly string[]).includes(g.id) ? { ...g, members: top.filter((t) => t.group === g.id).map((t) => t.ticker) } : g,
  );
}

/** % change between the close `days` sessions ago and the last close. */
export function changePct(bars: Bar[], days: number): number | null {
  if (bars.length <= days) return null;
  const a = bars[bars.length - 1 - days].c;
  const b = bars[bars.length - 1].c;
  return a > 0 ? (b / a - 1) * 100 : null;
}

function dailyReturns(bars: Bar[], days: number): Map<number, number> {
  const out = new Map<number, number>();
  const start = Math.max(1, bars.length - days);
  for (let i = start; i < bars.length; i++) {
    const day = Math.floor(bars[i].t / 86_400_000);
    if (bars[i - 1].c > 0) out.set(day, bars[i].c / bars[i - 1].c - 1);
  }
  return out;
}

/** Average pairwise correlation of daily returns over the last `days` sessions. */
export function cohesion(series: Bar[][], days = 20): number | null {
  const rets = series.map((b) => dailyReturns(b, days));
  const rs: number[] = [];
  for (let i = 0; i < rets.length; i++) {
    for (let j = i + 1; j < rets.length; j++) {
      const xs: number[] = [];
      const ys: number[] = [];
      for (const [d, x] of rets[i]) {
        const y = rets[j].get(d);
        if (y !== undefined) {
          xs.push(x);
          ys.push(y);
        }
      }
      if (xs.length >= 10) {
        const r = pearson(xs, ys);
        if (r !== null) rs.push(r);
      }
    }
  }
  return rs.length ? rs.reduce((a, b) => a + b, 0) / rs.length : null;
}

export interface GroupStats {
  id: SectorGroup["id"];
  label: string;
  etf: string | null;
  /** Group return (ETF if it has one, else equal-weight members) minus VOO, in % points. */
  rs1d: number | null;
  rs5d: number | null;
  rs20d: number | null;
  /** Share of members (or the ETF) up on the day / above their 20-day average. */
  breadthUpToday: number | null;
  breadthAbove20d: number | null;
  /** Average pairwise correlation of members' daily returns (20 sessions). */
  cohesion: number | null;
  /** −1 lagging … +1 leading. */
  score: number;
  status: "Leading" | "Lagging" | "In line";
  note: string;
}

const clamp = (v: number, lo = -1, hi = 1) => Math.max(lo, Math.min(hi, v));
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

export function groupStats(group: SectorGroup, bars: Record<string, Bar[]>): GroupStats | null {
  const bench = bars[BENCHMARK];
  const tickers = group.members.length ? group.members : group.etf ? [group.etf] : [];
  const present = tickers.filter((t) => (bars[t]?.length ?? 0) > 25);
  if (!present.length || !bench || bench.length < 25) return null;

  const groupChange = (days: number) => {
    if (group.etf && bars[group.etf]?.length) return changePct(bars[group.etf], days);
    return mean(present.map((t) => changePct(bars[t], days)).filter((x): x is number => x !== null));
  };
  const rs = (days: number) => {
    const g = groupChange(days);
    const b = changePct(bench, days);
    return g === null || b === null ? null : g - b;
  };
  const rs1d = group.id === "sp500" ? 0 : rs(1);
  const rs5d = group.id === "sp500" ? 0 : rs(5);
  const rs20d = group.id === "sp500" ? 0 : rs(20);

  const upToday = present.map((t) => changePct(bars[t], 1)).filter((x): x is number => x !== null);
  const above20 = present.map((t) => {
    const closes = bars[t].map((b) => b.c);
    const sma = closes.slice(-20).reduce((a, b) => a + b, 0) / 20;
    return closes[closes.length - 1] > sma;
  });
  const breadthUpToday = upToday.length ? upToday.filter((x) => x > 0).length / upToday.length : null;
  const breadthAbove20d = above20.length ? above20.filter(Boolean).length / above20.length : null;
  const coh = group.members.length >= 3 ? cohesion(present.map((t) => bars[t])) : null;

  // RS: 5d counts most, 20d confirms the trend, 1d is today's tape.
  const rsPart = clamp(0.5 * clamp((rs5d ?? 0) / 3) + 0.3 * clamp((rs20d ?? 0) / 6) + 0.2 * clamp((rs1d ?? 0) / 1.5));
  const breadthPart = breadthAbove20d === null ? 0 : (breadthAbove20d - 0.5) * 2;
  // Cohesion amplifies: a sector moving as one is a stronger signal either way.
  const amp = coh === null ? 1 : 0.75 + 0.5 * Math.max(0, coh);
  const score = clamp((0.7 * rsPart + 0.3 * breadthPart) * amp);
  const status: GroupStats["status"] = score >= 0.35 ? "Leading" : score <= -0.35 ? "Lagging" : "In line";

  const pp = (x: number | null) => (x === null ? "n/a" : `${x >= 0 ? "+" : ""}${x.toFixed(1)} pts`);
  const note =
    group.id === "sp500"
      ? "Benchmark"
      : `${status} the S&P: ${pp(rs5d)} over 5 days, ${pp(rs20d)} over 20` +
        (breadthAbove20d !== null && group.members.length ? `; ${Math.round(breadthAbove20d * 100)}% of members above their 20-day average` : "") +
        (coh !== null ? `; moving ${coh >= 0.6 ? "tightly together" : coh >= 0.4 ? "together" : "loosely"} (avg corr ${coh.toFixed(2)})` : "");

  return { id: group.id, label: group.label, etf: group.etf, rs1d, rs5d, rs20d, breadthUpToday, breadthAbove20d, cohesion: coh, score, status, note };
}

export interface TickerSetup {
  ticker: string;
  groupId: SectorGroup["id"] | null;
  direction: "Long" | "Short";
  price: number;
  /** −1 … +1, higher = better setup for this direction. */
  score: number;
  rs5d: number | null;
  rsi: number;
  atr: number;
  /** Nearest structure for target/stop on daily bars. */
  support: number;
  resistance: number;
  reasons: string[];
}

/**
 * Daily-bar setup check for one ticker in a direction:
 *   trend   close vs EMA20 and EMA50 (both above for calls, both below for puts)
 *   RSI     45–70 for calls (strong, not stretched), 30–55 for puts
 *   RS      outperforming VOO over 5 days for calls, underperforming for puts
 *   group   its sector's leadership score
 * Support/resistance: 20-session low/high (excluding today).
 */
export function tickerSetup(
  ticker: string,
  bars: Bar[],
  bench: Bar[],
  group: GroupStats | null,
  direction: "Long" | "Short",
): TickerSetup | null {
  if (bars.length < 60) return null;
  const closes = bars.map((b) => b.c);
  const price = closes[closes.length - 1];
  const e20 = ema(closes, 20).at(-1)!;
  const e50 = ema(closes, 50).at(-1)!;
  const r = rsi(closes, 14).at(-1)!;
  const a = atr(bars, 14).at(-1)!;
  if (![e20, e50, r, a].every(Number.isFinite)) return null;
  const dir = direction === "Long" ? 1 : -1;
  const own5 = changePct(bars, 5);
  const bench5 = changePct(bench, 5);
  const rs5d = own5 !== null && bench5 !== null ? own5 - bench5 : null;

  const reasons: string[] = [];
  const trendOk = direction === "Long" ? price > e20 && e20 > e50 : price < e20 && e20 < e50;
  const rsiOk = direction === "Long" ? r >= 45 && r <= 70 : r >= 30 && r <= 55;
  if (!trendOk || !rsiOk) return null;
  reasons.push(direction === "Long" ? "Above rising 20/50-day EMAs" : "Below falling 20/50-day EMAs");
  reasons.push(`RSI ${r.toFixed(0)} (${direction === "Long" ? "strong, not overbought" : "weak, not oversold"})`);

  const rsPart = rs5d === null ? 0 : clamp((dir * rs5d) / 4);
  if (rs5d !== null) reasons.push(`${rs5d >= 0 ? "+" : ""}${rs5d.toFixed(1)} pts vs S&P over 5 days`);
  const groupPart = group ? dir * group.score : 0;
  if (group && group.id !== "sp500") reasons.push(`${group.label} ${group.status.toLowerCase()}`);
  const score = clamp(0.45 * groupPart + 0.35 * rsPart + 0.2 * clamp(((price - e20) / a) * dir / 2));

  const prior = bars.slice(-21, -1);
  return {
    ticker,
    groupId: group?.id ?? null,
    direction,
    price,
    score,
    rs5d,
    rsi: r,
    atr: a,
    support: Math.min(...prior.map((b) => b.l)),
    resistance: Math.max(...prior.map((b) => b.h)),
    reasons,
  };
}

/**
 * Underlying target and stop for an options idea:
 *   calls: target = 20-day high if it's ≥ 1.5 ATR away, else price + 2 ATR;
 *          stop = the lower of the 20-day low and price − 1.5 ATR, but never
 *          more than 2.5 ATR below price
 *   puts mirror it.
 */
export function underlyingPlan(s: TickerSetup): { target: number; stop: number } {
  if (s.direction === "Long") {
    const target = s.resistance - s.price >= 1.5 * s.atr ? s.resistance : s.price + 2 * s.atr;
    const stop = Math.max(s.price - 2.5 * s.atr, Math.min(s.support, s.price - 1.5 * s.atr));
    return { target, stop };
  }
  const target = s.price - s.support >= 1.5 * s.atr ? s.support : s.price - 2 * s.atr;
  const stop = Math.min(s.price + 2.5 * s.atr, Math.max(s.resistance, s.price + 1.5 * s.atr));
  return { target, stop };
}

/** Which group a ticker belongs to (members first, then ETFs). */
export function groupOf(ticker: string, groups: SectorGroup[] = SECTOR_GROUPS): SectorGroup | null {
  return groups.find((g) => g.members.includes(ticker)) ?? groups.find((g) => g.etf === ticker) ?? null;
}
