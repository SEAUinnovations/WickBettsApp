// Sector leadership scan + options ideas (I/O side). Admin-only.
//
// 1. Daily bars (Yahoo, 6 months) for the top 25 Nasdaq-100 names and the
//    SMH / XLF / VOO / GLD / DIA / QQQ ETFs.
// 2. Leadership per sector group (sectors.ts): relative strength vs VOO,
//    breadth, and cohesion (are the members moving together).
// 3. Setups per ticker for calls and puts, gated by the market-context
//    coordinator (VIX, dollar, rates, analyst…) via the matching CFD view:
//    stocks/SMH/QQQ → NAS100, VOO/XLF → SPX500, DIA → US30, GLD → XAUUSD.
// 4. For the best few, a live options contract 21–45 days out from the real
//    chain, with the option's value projected at the underlying target and stop.
// Ideas are suggestions only. "Send to Signals" files one as a Watching
// signal for the normal admin review; nothing is published automatically.

import { watchlist } from "../options/watchlist.js";
import { randomUUID } from "node:crypto";
import { desc, eq } from "drizzle-orm";
import { db, autotradeAnalystReportsTable, signalsTable } from "../../lib/db.js";
import { logger } from "../../lib/logger.js";
import { fetchYahooDailyBars } from "../intradayData.js";
import { fetchOptionsChain, contractMidPrice, selectContract } from "../optionsChain.js";
import { blackScholes, formatExpirationCode, formatExpirationLabel, pickStrike } from "../optionsModel.js";
import type { Bar } from "./strategy.js";
import { fetchNasdaq100Constituents, fetchNasdaqMarketCaps } from "../stockUniverse.js";
import {
  BENCHMARK,
  ETF_UNIVERSE,
  SECTOR_GROUPS,
  TOP25_NASDAQ,
  buildSectorGroups,
  classifyTicker,
  groupOf,
  rankTopByMarketCap,
  type SectorGroup,
  groupStats,
  tickerSetup,
  underlyingPlan,
  type GroupStats,
  type TickerSetup,
} from "./sectors.js";
import type { CanonSymbol } from "./symbols.js";
import { notifyAdmins } from "../../utils/adminAlerts.js";
import { nyRegularSession } from "../../utils/marketHours.js";
import { ideaSections } from "./tradePlan.js";

/** Current market-context bias for a CFD symbol, or null if no fresh snapshot. Passed in to avoid a module cycle. */
export type ContextLookup = (sym: CanonSymbol) => number | null;

const MIN_DTE = 21;
const MAX_DTE = 45;
/** Max premium per share ($15 = $1,500 per contract). */
const MAX_PREMIUM = 15;
const MAX_CALL_IDEAS = 3;
const MAX_PUT_IDEAS = 2;
const MIN_SETUP_SCORE = 0.3;

export interface OptionIdea {
  id: string;
  ticker: string;
  group: string | null;
  direction: "Long" | "Short";
  optionType: "Call" | "Put";
  contract: string;
  expiration: string;
  dte: number;
  strike: number;
  premium: number;
  bid: number;
  ask: number;
  iv: number;
  delta: number;
  gamma: number;
  theta: number;
  vega: number;
  openInterest: number;
  underlying: { price: number; target: number; stop: number };
  option: { target: number; stop: number };
  score: number;
  reasons: string[];
  contextNote: string | null;
  publishedSignalId: string | null;
}

export interface Universe {
  asOf: number;
  source: "market-cap" | "fallback";
  top: Array<{ ticker: string; group: "semis" | "software" | "megacap" | "other"; marketCap: number }>;
  note: string;
}

export interface SectorScan {
  at: number;
  universe?: { asOf: number; source: Universe["source"]; note: string };
  groups: GroupStats[];
  headline: string;
  ideas: OptionIdea[];
  skipped: string[];
  missingData: string[];
}

let latestScan: SectorScan | null = null;
let universe: Universe | null = null;

const FALLBACK_UNIVERSE = (): Universe => ({
  asOf: 0,
  source: "fallback",
  top: TOP25_NASDAQ.map((t) => ({ ticker: t, group: classifyTicker(t, null), marketCap: 0 })),
  note: "Built-in list (market-cap refresh not available yet)",
});

/**
 * Top 25 Nasdaq-100 names by market cap, refreshed weekly (Wikipedia
 * membership × Nasdaq screener market caps) and persisted so restarts don't
 * lose it. Keeps the previous list, or the built-in one, if a refresh fails.
 */
export async function currentUniverse(): Promise<Universe> {
  if (!universe) {
    try {
      const [row] = await db
        .select()
        .from(autotradeAnalystReportsTable)
        .where(eq(autotradeAnalystReportsTable.kind, "nasdaq_top25"))
        .orderBy(desc(autotradeAnalystReportsTable.createdAt))
        .limit(1);
      universe = row ? (row.data as Universe) : FALLBACK_UNIVERSE();
    } catch {
      universe = FALLBACK_UNIVERSE();
    }
  }
  if (Date.now() - universe.asOf < 7 * 24 * 3_600_000) return universe;
  try {
    const [members, caps] = await Promise.all([fetchNasdaq100Constituents(), fetchNasdaqMarketCaps()]);
    const top = rankTopByMarketCap(members, caps);
    if (!top) throw new Error("market-cap ranking matched too few Nasdaq-100 members");
    const prev = new Set(universe.top.map((t) => t.ticker));
    const added = top.filter((t) => !prev.has(t.ticker)).map((t) => t.ticker);
    universe = {
      asOf: Date.now(),
      source: "market-cap",
      top,
      note: `Top 25 by market cap as of ${new Date().toISOString().slice(0, 10)}` + (added.length && prev.size ? `; new: ${added.join(", ")}` : ""),
    };
    await db.insert(autotradeAnalystReportsTable).values({ id: randomUUID(), kind: "nasdaq_top25", data: universe as any });
    logger.info({ top: top.map((t) => t.ticker) }, "[autotrade] refreshed Nasdaq top 25");
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err) }, "[autotrade] Nasdaq top-25 refresh failed; keeping previous list");
    // Retry in a day rather than every scan.
    universe = { ...universe, asOf: Math.max(universe.asOf, Date.now() - 6 * 24 * 3_600_000) };
  }
  return universe;
}
let loaded = false;
let inflight: Promise<SectorScan> | null = null;

export async function latestSectorScan(): Promise<SectorScan | null> {
  if (!loaded) {
    loaded = true;
    try {
      const [row] = await db
        .select()
        .from(autotradeAnalystReportsTable)
        .where(eq(autotradeAnalystReportsTable.kind, "sector_scan"))
        .orderBy(desc(autotradeAnalystReportsTable.createdAt))
        .limit(1);
      if (row) latestScan = row.data as SectorScan;
    } catch (err) {
      logger.warn({ err }, "[autotrade] could not load sector scan");
    }
  }
  return latestScan;
}

export function runSectorScan(ctx?: ContextLookup): Promise<SectorScan> {
  if (ctx) lookup = ctx;
  if (!inflight) inflight = doScan().finally(() => (inflight = null));
  return inflight;
}

async function fetchAll(tickers: string[]): Promise<{ bars: Record<string, Bar[]>; missing: string[] }> {
  const bars: Record<string, Bar[]> = {};
  const missing: string[] = [];
  const queue = [...tickers];
  await Promise.all(
    Array.from({ length: 6 }, async () => {
      for (let t = queue.shift(); t; t = queue.shift()) {
        const raw = await fetchYahooDailyBars(t, "6mo");
        const b = raw.map((x) => ({ t: Date.parse(x.date), o: x.open, h: x.high, l: x.low, c: x.close })).filter((x) => Number.isFinite(x.t));
        if (b.length > 25) bars[t] = b;
        else missing.push(t);
      }
    }),
  );
  return { bars, missing };
}

let lookup: ContextLookup = () => null;

/** Market-context view for a stock/ETF, via the CFD it tracks. */
function contextFor(ticker: string): { sym: CanonSymbol; bias: number } | null {
  const sym: CanonSymbol = ticker === "GLD" ? "XAUUSD" : ticker === "DIA" ? "US30" : ticker === "VOO" || ticker === "XLF" ? "SPX500" : "NAS100";
  const bias = lookup(sym);
  return bias === null ? null : { sym, bias };
}

/** Semiconductor leadership score from the latest scan (−1…+1), if recent. */
export function semisLeadership(maxAgeMs = 26 * 3_600_000): number | null {
  if (!latestScan || Date.now() - latestScan.at > maxAgeMs) return null;
  return latestScan.groups.find((g) => g.id === "semis")?.score ?? null;
}

/** Weekdays 11:00–21:00 UTC, refresh every 2 hours. Called from the runner. */
export async function maybeRunSectorScan(ctx: ContextLookup): Promise<void> {
  await latestSectorScan();
  const now = new Date();
  const day = now.getUTCDay();
  const h = now.getUTCHours();
  if (day === 0 || day === 6 || h < 11 || h >= 21) return;
  if (latestScan && now.getTime() - latestScan.at < 2 * 3_600_000) return;
  try {
    const scan = await runSectorScan(ctx);
    alertNewIdeas(scan);
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err) }, "[autotrade] sector scan failed");
  }
}

/** ticker:direction → UTC date it was last emailed, so each setup alerts once a day. */
const alertedIdeas = new Map<string, string>();

/** Emails options ideas that weren't already sent today, with full targets. */
export function alertNewIdeas(scan: SectorScan): void {
  if (process.env.AUTOTRADE_ALERT_OPTIONS_IDEAS === "false") return;
  const today = new Date(scan.at).toISOString().slice(0, 10);
  // Outside the New York session nothing is sent and nothing is marked as alerted.
  if (!nyRegularSession()) return;
  const fresh = scan.ideas.filter((i) => alertedIdeas.get(`${i.ticker}:${i.direction}`) !== today);
  if (!fresh.length) return;
  for (const i of fresh) alertedIdeas.set(`${i.ticker}:${i.direction}`, today);
  const names = fresh.map((i) => `${i.ticker} ${i.optionType.toLowerCase()}`).join(", ");
  notifyAdmins({
    level: "info",
    title: `Options ideas: ${names}`.slice(0, 120),
    body: `${scan.headline} ${fresh.length} new idea${fresh.length === 1 ? "" : "s"} with targets and stops.`,
    sections: ideaSections(fresh, scan.headline, 8),
    email: true,
    dedupeKey: `ideas:${today}:${fresh.map((i) => i.contract).join(",")}`,
    // Options only trade in the New York session: ideas outside it wait (the scan repeats in session).
    nySessionOnly: true,
  });
}

async function doScan(): Promise<SectorScan> {
  const now = Date.now();
  const uni = await currentUniverse();
  const groupDefs: SectorGroup[] = uni.source === "fallback" ? SECTOR_GROUPS : buildSectorGroups(uni.top);
  // The options watchlist (semis, cyber, banks, Dow industrials, big tech) is
  // scanned too, so swing option ideas come from it as well as the top 25.
  const tickers = [...new Set([...uni.top.map((t) => t.ticker), ...watchlist().filter((t) => t !== "SPY" && t !== "QQQ"), ...ETF_UNIVERSE])];
  const { bars, missing } = await fetchAll(tickers);
  if (!bars[BENCHMARK]) throw new Error("Couldn't load VOO, the benchmark; try again shortly");

  const groups = groupDefs.map((g) => groupStats(g, bars)).filter((g): g is GroupStats => g !== null);
  const byId = new Map(groups.map((g) => [g.id, g]));
  const ranked = groups.filter((g) => g.id !== "sp500").sort((a, b) => b.score - a.score);
  const leaders = ranked.filter((g) => g.status === "Leading");
  const laggards = ranked.filter((g) => g.status === "Lagging");
  const headline =
    (leaders.length ? `Leading: ${leaders.map((g) => g.label).join(", ")}.` : "No sector clearly leading.") +
    (laggards.length ? ` Lagging: ${laggards.map((g) => g.label).join(", ")}.` : "") +
    (byId.get("semis")?.status === "Leading" && (byId.get("semis")?.cohesion ?? 0) >= 0.5
      ? " Semiconductors are leading as a group — a classic sign they're carrying the rally."
      : "");

  // Setups in both directions, gated by market context.
  const skipped: string[] = [];
  const setups: TickerSetup[] = [];
  for (const ticker of tickers) {
    if (!bars[ticker]) continue;
    const g = groupOf(ticker, groupDefs);
    const gs = g ? byId.get(g.id) ?? null : null;
    for (const direction of ["Long", "Short"] as const) {
      const s = tickerSetup(ticker, bars[ticker], bars[BENCHMARK], gs, direction);
      if (!s || s.score < MIN_SETUP_SCORE) continue;
      const ctx = contextFor(ticker);
      if (ctx && (direction === "Long" ? ctx.bias : -ctx.bias) <= -0.35) {
        skipped.push(`${ticker} ${direction === "Long" ? "calls" : "puts"}: market context (${ctx.sym} ${ctx.bias.toFixed(2)}) against it`);
        continue;
      }
      setups.push(s);
    }
  }
  const pick = (dir: "Long" | "Short", n: number) =>
    setups.filter((s) => s.direction === dir).sort((a, b) => b.score - a.score).slice(0, n + 3); // a few spares if chains fail

  const ideas: OptionIdea[] = [];
  for (const [dir, n] of [["Long", MAX_CALL_IDEAS], ["Short", MAX_PUT_IDEAS]] as const) {
    let got = 0;
    for (const s of pick(dir, n)) {
      if (got >= n) break;
      const idea = await buildIdea(s, byId, groupDefs);
      if (typeof idea === "string") skipped.push(idea);
      else {
        ideas.push(idea);
        got++;
      }
    }
  }

  const scan: SectorScan = {
    at: now,
    universe: { asOf: uni.asOf, source: uni.source, note: uni.note },
    groups,
    headline,
    ideas,
    skipped: skipped.slice(0, 20),
    missingData: missing,
  };
  latestScan = scan;
  try {
    await db.insert(autotradeAnalystReportsTable).values({ id: randomUUID(), kind: "sector_scan", data: scan as any });
  } catch (err) {
    logger.warn({ err }, "[autotrade] could not store sector scan");
  }
  return scan;
}

async function buildIdea(s: TickerSetup, groups: Map<string, GroupStats>, groupDefs: SectorGroup[]): Promise<OptionIdea | string> {
  const optionType = s.direction === "Long" ? "Call" : "Put";
  const chain = await fetchOptionsChain(s.ticker, MIN_DTE, MAX_DTE);
  if (!chain) return `${s.ticker}: no live options chain`;
  const picked = selectContract(chain, optionType, pickStrike(s.price, s.direction, 0.02), MAX_PREMIUM);
  if (!picked) return `${s.ticker}: no ${optionType.toLowerCase()} under $${MAX_PREMIUM}/share near the money`;
  if (picked.daysToExpiration < 14) return `${s.ticker}: nearest expiration too short (${picked.daysToExpiration} days)`;
  const premium = contractMidPrice(picked);
  const iv = picked.impliedVolatility > 0 ? picked.impliedVolatility : 0.35;
  const dte = Math.max(1, picked.daysToExpiration);
  const greeks = blackScholes(s.price, picked.strike, dte, iv, optionType);
  const plan = underlyingPlan(s);
  // Value at target/stop assuming ~5 trading days pass.
  const later = Math.max(1, dte - 7);
  const optTarget = blackScholes(plan.target, picked.strike, later, iv, optionType).price;
  const optStop = blackScholes(plan.stop, picked.strike, later, iv, optionType).price;
  const ctx = contextFor(s.ticker);
  const g = groupOf(s.ticker, groupDefs);
  return {
    id: randomUUID(),
    ticker: s.ticker,
    group: g ? groups.get(g.id)?.label ?? g.label : null,
    direction: s.direction,
    optionType,
    contract: `${s.ticker} ${formatExpirationCode(picked.expirationDate)} ${picked.strike} ${optionType === "Call" ? "C" : "P"}`,
    expiration: formatExpirationLabel(picked.expirationDate),
    dte,
    strike: picked.strike,
    premium,
    bid: picked.bid,
    ask: picked.ask,
    iv,
    delta: greeks.delta,
    gamma: greeks.gamma,
    theta: greeks.theta,
    vega: greeks.vega,
    openInterest: picked.openInterest,
    underlying: { price: s.price, target: plan.target, stop: plan.stop },
    option: { target: optTarget, stop: optStop },
    score: s.score,
    reasons: s.reasons,
    contextNote: ctx ? `${ctx.sym} context bias ${ctx.bias >= 0 ? "+" : ""}${ctx.bias.toFixed(2)}` : null,
    publishedSignalId: null,
  };
}

/** Files an idea as a Watching options signal for the normal admin review. */
export async function publishIdea(ideaId: string, adminUserId: string | null): Promise<string> {
  const scan = await latestSectorScan();
  const idea = scan?.ideas.find((i) => i.id === ideaId);
  if (!scan || !idea) throw new Error("Idea not found in the latest scan; run the scan again");
  if (idea.publishedSignalId) return idea.publishedSignalId;
  const id = randomUUID();
  const $ = (n: number) => `$${n.toFixed(2)}`;
  await db.insert(signalsTable).values({
    id,
    asset: idea.ticker,
    sector: idea.group,
    market: "Stocks",
    direction: idea.direction,
    status: "Watching",
    style: "Swing",
    entry: $(idea.premium),
    target: $(idea.option.target),
    stop: $(idea.option.stop),
    timeframe: `${idea.expiration} expiry`,
    risk: "Medium",
    analysis:
      `Sector-leadership options idea. ${idea.reasons.join("; ")}. ` +
      `Underlying ${$(idea.underlying.price)}: target ${$(idea.underlying.target)}, invalidation ${$(idea.underlying.stop)}. ` +
      `Option values at target/stop are modeled (Black-Scholes at ${(idea.iv * 100).toFixed(0)}% IV, ~1 week elapsed); ` +
      `the contract, bid/ask and open interest are from a live chain at scan time (${new Date(scan.at).toISOString().slice(0, 16).replace("T", " ")} UTC). ` +
      `Verify current pricing before publishing.` +
      (idea.contextNote ? ` Market context: ${idea.contextNote}.` : ""),
    isOption: true,
    optionType: idea.optionType,
    contract: idea.contract,
    expiration: idea.expiration,
    strike: $(idea.strike),
    premium: $(idea.premium),
    bid: idea.bid > 0 ? $(idea.bid) : null,
    ask: idea.ask > 0 ? $(idea.ask) : null,
    impliedVolatility: `${(idea.iv * 100).toFixed(1)}%`,
    delta: Number(idea.delta.toFixed(3)),
    gamma: Number(idea.gamma.toFixed(4)),
    theta: Number(idea.theta.toFixed(3)),
    vega: Number(idea.vega.toFixed(3)),
    openInterest: idea.openInterest > 0 ? String(idea.openInterest) : null,
    source: "auto",
    createdBy: adminUserId,
  });
  idea.publishedSignalId = id;
  return id;
}
