// The options lab: runs the options lanes (lanes.ts) end to end on Alpaca
// paper, on every horizon. 0DTE is the priority strategy; day trades (next
// expiry, flat by the close) and swings (monthly contracts, held days) learn
// the same way.
//
//   Backtest  (nightly, and for new lanes)  replays recent sessions on real
//             option bars from Alpaca: 5-minute bars for 0DTE and day lanes,
//             daily bars for swing lanes.
//   Paper     (live)  0DTE and day lanes take their own ORB signal once a day
//             (09:45 to their cutoff) and are flat by 15:55; swing lanes check
//             the daily chart at 15:45 and hold up to their day limit. One
//             contract, limit at the ask, its own target, stop and time stop,
//             checked every 10 seconds in market hours, trailing like GenesisFX.
//   Learn     (16:30 ET)  re-scores every lane on its real paper trades
//             (consistency first), promotes / demotes / retires, breeds
//             variants of the best, and backtests the new ones.
// Paper trades are recorded with the features at entry so later analysis can
// find what separates the winners. The best proven 0DTE lane drives the live
// 0DTE desk's rules (zeroDteDesk.ts).

import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, ne } from "drizzle-orm";
import { botWatchlistsTable, db, optionLanesTable, optionPaperTradesTable, type BotWatchlist, type OptionLane, type OptionPaperTrade } from "../../lib/db.js";
import { logger } from "../../lib/logger.js";
import { claimOnce, notifyAdmins } from "../../utils/adminAlerts.js";
import { nyClock } from "../autotrade/sessions.js";
import { nyDate, nyMinutes, OPTIONS_FIRST_ENTRY_MIN, orbSignal, sessionBars, type Bar5 } from "../robinhood/zeroDte.js";
import * as alpaca from "./client.js";
import { chooseContract, rankFits, rateTicker, relVolume, type TickerFit } from "../options/affordability.js";
import { calendarDaysBetween, cleanTickers, OPTIONS_WATCHLIST, SECTOR_CANDIDATES, dailyExpiry, isExpiryDay, nextExpiry, setChosenWatchlist, strikeStep, swingExpiry, watchlist, watchlistIsCustom } from "../options/watchlist.js";
import { projectTakeProfit, type Projection } from "./projection.js";
import { assessReadiness, RECORD_DAYS_MAX, type Readiness } from "../options/liveReadiness.js";
import { getBotRules } from "../botMode.js";
import { optionsStandards } from "../liveGates.js";
import { optionsCapital, optionsEntryBudget } from "../capital.js";
import { optionTrailStop } from "../autotrade/trailing.js";
import { modelOptionsDay, spxModelPrice, spxwSymbol, SPX_STRIKE_STEP } from "./lanes.js";
import { yahooChart, vixFor } from "../robinhood/spxData.js";
import { withRealRules } from "../options/realRules.js";
import { confluenceGate, confluenceStats, type Tags } from "../autotrade/confluence.js";
import { edgeEngage, learnedWeights } from "../autotrade/setupScore.js";
import { OPTIONS_EDGE_GATE, entryEdge, entryTags, genesisIdea, greeksConfluence, isGenesisSignal, signalLabel, underlyingExit, underlyingLevels } from "./genesisOptions.js";
import { confirmedOrb, GENESIS_HISTORY_BARS, replayGenesisDay } from "./lanes.js";
import { flowConfirms, tapeEvidence } from "./flow.js";
import { planStrike, vol5m, type StrikePlan } from "./liquidity.js";
import { wallConfluence } from "./walls.js";
import { buyerPremiumCheck, entryTicket, OPTIONS_RULES, realizedVol } from "./optionsMath.js";
import { normCdf, PROB, projectOverTime, targetProbability } from "./targetProb.js";
import { optionLaneBasis } from "../tradeBasis.js";
import { distributionEdge, tooRich } from "./marketImplied.js";
import { dividendBlock, earningsBlock, ivBlock } from "./eventRules.js";
import { ivStatsFor, nextEarnings, snapshotIv, upcomingDividends } from "./optionsData.js";
import { performanceReport, type Report } from "./report.js";
import { calibrate, costGate as costGateFees, laneKelly as laneKellyMax, type Calibration } from "./edgeMath.js";
import { blendedScore, clampParams, COST, PROMOTION, describeLane, HORIZON_LABEL, STAGE_LABEL, laneKey, laneStats, MAX_ENTRY_PRICE, MIN_ENTRY_PRICE, mutate, nextStage, replayDay, replaySwing, seedLanes, strikeWindow, SWING, swingSignal, swingSignals, type Horizon, type LaneParams, type LaneStats, type OptionBarsDay, type ReplayTrade, type Stage } from "./lanes.js";

export const LAB = {
  backtestSessions: Math.max(10, Number(process.env.ALPACA_LAB_SESSIONS) || 40),
  /** Active (non-retired) lanes kept at most. */
  maxActive: 320,
  childrenPerNight: 4,
  strikeStep: 1,
  /** Contracts per paper trade. */
  qty: 1,
  entryFillTimeoutMs: 2 * 60_000,
  flattenMin: 15 * 60 + 55,
  /** Swing entries are checked once a day, near the close. */
  swingEntryMin: 15 * 60 + 45,
  /** Swing backtest: most recent signals replayed per ticker. */
  swingSignals: 60,
  /** Broker-side failures (rejected or unfilled orders) a 0DTE / day lane may have in one day before it waits for tomorrow. */
  maxRetriesPerDay: 3,
  /**
   * Signals a lane may pass on in one day (no strike pays, premium too rich, costs eat the edge…).
   * Until Dec 18 these counted toward the 3 retries above, so every day-trade lane had used its
   * day by about 10:45 ET without sending one order. A pass only bounds the rows written; the
   * lane still waits for its next fresh candle.
   */
  maxSkipsPerDay: 15,
  /** Most contracts an Active (proven) lane may buy at half Kelly. Lanes on test buy one. */
  maxQty: 5,
} as const;

const status = {
  lastBacktestAt: null as number | null,
  lastLearnAt: null as number | null,
  lastError: null as string | null,
  running: false,
  keyCheck: null as string | null,
  /** Entry scans: proof the lab is watching for trades every minute of the session. */
  lastEntryScanAt: null as number | null,
  scansToday: 0,
  scanDay: null as string | null,
};
/**
 * Guide 05: how well the lab's take-profit probabilities matched what happened, per horizon.
 * Refreshed at every regrade; the entry gate scales probabilities by it once a horizon has
 * CALIBRATION_MIN scored trades.
 */
const calib = new Map<Horizon, Calibration>();
let calibAt = 0;
export function labStatus() {
  return { configured: alpaca.alpacaConfigured(), ...status, calibration: Object.fromEntries(calib) };
}

/** Scores every closed paper trade's recorded P(take-profit) against whether the take-profit price was reached. */
export async function refreshCalibration(): Promise<void> {
  const lanes = new Map(((await db.select().from(optionLanesTable)) as OptionLane[]).map((l) => [l.id, l]));
  const closed = (await db.select().from(optionPaperTradesTable).where(eq(optionPaperTradesTable.status, "closed"))) as OptionPaperTrade[];
  const rows = new Map<Horizon, Array<{ p: number; hit: boolean }>>();
  for (const t of closed) {
    const f = (t.features ?? {}) as { optionTpProb?: unknown };
    const l = lanes.get(t.laneId);
    if (!l || typeof f.optionTpProb !== "number" || t.entryPrice === null) continue;
    const p = paramsOf(l);
    const hit = (t.bestPrice ?? t.exitPrice ?? 0) >= t.entryPrice * (1 + p.tpPct / 100) - 1e-9;
    (rows.get(p.horizon) ?? rows.set(p.horizon, []).get(p.horizon)!).push({ p: f.optionTpProb, hit });
  }
  for (const h of ["0dte", "day", "swing"] as const) calib.set(h, calibrate(rows.get(h) ?? []));
  calibAt = Date.now();
}

// ── Data: underlying sessions + that day's 0DTE option bars ────────────────

const dayCache = new Map<string, { bars: Bar5[]; options: OptionBarsDay }>();

function isoDayBounds(date: string): { start: string; end: string } {
  // 09:25–16:05 New York, generously in UTC (13:00–21:30 covers EST and EDT).
  return { start: `${date}T13:00:00Z`, end: `${date}T21:30:00Z` };
}

/**
 * Intraday sessions with that day's option bars: 0DTE lanes use contracts
 * expiring that day (expiry days only), day lanes the next expiry after it.
 */
/** SPX lanes: Yahoo's ^GSPC 5-minute bars (60 days) with modeled SPXW option bars. */
async function spxSessions(count: number): Promise<Session[]> {
  const all = await yahooChart("^GSPC", "5m", "60d");
  const byDay = new Map<string, Bar5[]>();
  for (const b of all) (byDay.get(nyDate(b.t)) ?? byDay.set(nyDate(b.t), []).get(nyDate(b.t))!).push(b);
  const today = nyDate(Date.now());
  const out: Session[] = [];
  const reg = sessionBars(all);
  for (const date of [...byDay.keys()].filter((d) => d < today).sort().slice(-count)) {
    const vix = await vixFor(date);
    if (!vix) continue;
    const bars = byDay.get(date)!;
    out.push({ date, bars, options: modelOptionsDay(bars, vix), history: reg.filter((b) => nyDate(b.t) <= date) });
  }
  return out;
}

/** One backtest session; history = regular-session 5m bars up to the end of that day (GenesisFX lanes). */
type Session = { date: string; bars: Bar5[]; options: OptionBarsDay; history: Bar5[] };

/** Is this lane's underlying the SPX index (modeled prices, simulated fills)? */
export const isSpx = (u: string) => u === "SPX";
export const isModelContract = (c: string) => c.startsWith("SPXW");

async function sessionsFor(underlying: string, count: number, horizon: "0dte" | "day" = "0dte"): Promise<Session[]> {
  if (isSpx(underlying)) return horizon === "0dte" ? spxSessions(count) : [];
  // Weekly-expiry tickers only have a 0DTE day once a week: look back further.
  if (horizon === "0dte" && !dailyExpiry(underlying)) count = count * 3;
  const end = new Date();
  const start = new Date(end.getTime() - Math.ceil(count * 1.6 + 7) * 86_400_000);
  const all = await alpaca.stockBars(underlying, start.toISOString(), end.toISOString());
  const byDay = new Map<string, Bar5[]>();
  for (const b of all) (byDay.get(nyDate(b.t)) ?? byDay.set(nyDate(b.t), []).get(nyDate(b.t))!).push(b);
  const today = nyDate(Date.now());
  const dates = [...byDay.keys()].filter((d) => d < today).sort().slice(-count).filter((d) => horizon === "day" || isExpiryDay(underlying, d));
  const out: Session[] = [];
  const reg = sessionBars(all);
  for (const date of dates) {
    const key = `${underlying}:${date}:${horizon}`;
    const expiry = horizon === "0dte" ? date : nextExpiry(underlying, date);
    let hit = dayCache.get(key);
    if (!hit) {
      const bars = byDay.get(date)!;
      const px = bars[bars.length - 1]?.c ?? 100;
      const strikes = strikeWindow(bars, strikeStep(px), px * 0.02);
      const syms: Array<{ sym: string; strike: number; type: "call" | "put" }> = [];
      for (const k of strikes) for (const type of ["call", "put"] as const) syms.push({ sym: alpaca.occSymbol(underlying, expiry, type, k), strike: k, type });
      const { start: s, end: e } = isoDayBounds(date);
      const ob = await alpaca.optionBars(syms.map((x) => x.sym), s, e).catch(() => ({}) as Record<string, alpaca.AlpacaBar[]>);
      const options: OptionBarsDay = {};
      for (const x of syms) if (ob[x.sym]?.length) options[x.sym] = { strike: x.strike, type: x.type, bars: ob[x.sym]! };
      hit = { bars, options };
      if (Object.keys(options).length) dayCache.set(key, hit);
      // Kept small: each day holds a strike window of option bars, and 400 of them filled ~6 GB
      // and crashed the server (Dec 14). The cache is also cleared after every backtest run.
      if (dayCache.size > 40) dayCache.delete(dayCache.keys().next().value!);
    }
    if (Object.keys(hit.options).length) out.push({ date, ...hit, history: reg.filter((b) => nyDate(b.t) <= date) });
  }
  return out;
}

type SwingSetup = { signal: { date: string; side: "call" | "put"; price: number }; options: Parameters<typeof replaySwing>[1] };
const swingCache = new Map<string, SwingSetup>();

/** Daily bars for the last ~14 months (enough for the 50-day trend and a year of signals). */
async function dailyBars(underlying: string, endIso = new Date().toISOString()): Promise<Bar5[]> {
  const start = new Date(Date.parse(endIso) - 420 * 86_400_000).toISOString();
  return alpaca.stockBars(underlying, start, endIso, "1Day");
}

/**
 * Swing setups: each recent daily signal with the daily bars of monthly
 * contracts 3–6 weeks out, from at the money to six strikes out.
 */
async function swingSetupsFor(underlying: string): Promise<SwingSetup[]> {
  const daily = await dailyBars(underlying);
  const today = nyDate(Date.now());
  const sigs = swingSignals(daily).filter((x) => calendarDaysBetween(x.date, today) >= 3).slice(-LAB.swingSignals);
  const out: SwingSetup[] = [];
  for (const sig of sigs) {
    const key = `${underlying}:${sig.date}:swing`;
    let hit = swingCache.get(key);
    if (!hit) {
      const expiry = swingExpiry(sig.date);
      const step = strikeStep(sig.price);
      const atm = Math.round(sig.price / step) * step;
      const strikes = Array.from({ length: 7 }, (_, j) => Math.round((sig.side === "call" ? atm + j * step : atm - j * step) * 100) / 100).filter((k) => k > 0);
      const syms = strikes.map((k) => ({ sym: alpaca.occSymbol(underlying, expiry, sig.side, k), strike: k }));
      const end = new Date(Math.min(Date.now(), Date.parse(`${expiry}T21:00:00Z`))).toISOString();
      const ob = await alpaca.optionBars(syms.map((x) => x.sym), `${sig.date}T13:00:00Z`, end, "1Day").catch(() => ({}) as Record<string, alpaca.AlpacaBar[]>);
      const options: SwingSetup["options"] = {};
      for (const x of syms) if (ob[x.sym]?.length) options[x.sym] = { strike: x.strike, type: sig.side, expiry, bars: ob[x.sym]! };
      hit = { signal: { date: sig.date, side: sig.side, price: sig.price }, options };
      if (Object.keys(options).length) swingCache.set(key, hit);
      if (swingCache.size > 300) swingCache.delete(swingCache.keys().next().value!);
    }
    if (Object.keys(hit.options).length) out.push(hit);
  }
  return out;
}

/** A swing lane's backtest: one position at a time, signals in date order. */
function replaySwingLane(setups: SwingSetup[], p: LaneParams): ReplayTrade[] {
  const trades: ReplayTrade[] = [];
  let busyUntil = "";
  for (const s of setups) {
    if (s.signal.date < busyUntil) continue;
    const t = replaySwing(s.signal, s.options, p);
    if (!t) continue;
    trades.push(t);
    busyUntil = t.exitDate ?? t.date;
  }
  return trades;
}

// ── Bot watchlist (picked in the app) ───────────────────────────────────────

/** SPX lanes are the live 0DTE desk's priority and always run. */
const onWatchlist = (u: string) => u === "SPX" || watchlist().includes(u);

/** Loads the admin's picked watchlist (bot_watchlists row "options") into memory. */
export async function loadBotWatchlist(): Promise<void> {
  const [row] = (await db.select().from(botWatchlistsTable).where(eq(botWatchlistsTable.id, "options"))) as BotWatchlist[];
  setChosenWatchlist(row ? cleanTickers(row.tickers) : null);
}

/**
 * Saves the picked list. New tickers get their seed lanes and a backtest right
 * away (in the background); tickers taken off stop taking new paper trades
 * (their open trades keep their exits, and their lanes and records are kept).
 * An empty list goes back to the built-in watchlist.
 */
export async function saveBotWatchlist(raw: unknown): Promise<{ tickers: string[]; custom: boolean }> {
  const tickers = cleanTickers(raw);
  if (tickers.length) {
    await db
      .insert(botWatchlistsTable)
      .values({ id: "options", tickers: tickers as any, updatedAt: new Date() })
      .onConflictDoUpdate({ target: botWatchlistsTable.id, set: { tickers: tickers as any, updatedAt: new Date() } });
  } else {
    await db.delete(botWatchlistsTable).where(eq(botWatchlistsTable.id, "options"));
  }
  setChosenWatchlist(tickers.length ? tickers : null);
  if (alpaca.alpacaConfigured() && !status.running) void ensureSeeded().then(() => backtestLanes()).catch(() => undefined);
  return { tickers: watchlist(), custom: watchlistIsCustom() };
}

// ── Affordability: which tickers' options fit the account ─────────────────

type AffordRaw = Omit<TickerFit, "fit" | "contracts" | "score" | "note" | "cost">;
let affordCache: { at: number; rows: AffordRaw[]; running: boolean; error: string | null } = { at: 0, rows: [], running: false, error: null };
const AFFORD_TTL_MS = 15 * 60_000;

/** Every watchlist ticker plus the sector candidates, with its sector. */
function affordUniverse(): Array<{ ticker: string; group: string; onWatchlist: boolean }> {
  const wl = new Set(watchlist());
  const groupOfT = new Map<string, string>();
  for (const [g, list] of Object.entries(OPTIONS_WATCHLIST)) for (const t of list) groupOfT.set(t, g);
  for (const [g, list] of Object.entries(SECTOR_CANDIDATES)) for (const t of list) if (!groupOfT.has(t)) groupOfT.set(t, g);
  const all = [...new Set([...wl, ...groupOfT.keys()])];
  return all.map((t) => ({ ticker: t, group: groupOfT.get(t) ?? "bigtech", onWatchlist: wl.has(t) }));
}

/** Prices the contract the bot would buy on every ticker (next weekly expiry). Slow (~1 request per ticker); cached 15 min. */
async function runAffordScan(now: number): Promise<void> {
  if (affordCache.running) return;
  affordCache.running = true;
  try {
    const uni = affordUniverse();
    const snaps = await alpaca.stockSnapshots(uni.map((u) => u.ticker));
    const day = nyDate(now);
    const rows: AffordRaw[] = [];
    const queue = [...uni];
    const worker = async () => {
      for (let u = queue.shift(); u; u = queue.shift()) {
        const snap = snaps[u.ticker];
        if (!snap) continue;
        const expiry = nextExpiry(u.ticker, day);
        const ch = await alpaca.chain(u.ticker, expiry).catch(() => [] as alpaca.ChainQuote[]);
        const changePct = snap.prevClose > 0 ? ((snap.price - snap.prevClose) / snap.prevClose) * 100 : null;
        rows.push({ ...u, spot: snap.price, volume: snap.volume, changePct, rvol: relVolume(snap.volume, snap.prevVolume, nyMinutes(now)), expiry, call: chooseContract(ch, snap.price, "call"), put: chooseContract(ch, snap.price, "put") });
        await new Promise((r) => setTimeout(r, 250)); // stay well under the data API's rate limit
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    affordCache = { at: Date.now(), rows, running: false, error: null };
  } catch (err) {
    affordCache = { ...affordCache, running: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Which tickers' options a balance can trade, best first. balance defaults to
 * the lab's paper capital. Returns the last scan at once and refreshes in the
 * background when it's over 15 minutes old.
 */
export async function affordability(balance?: number, refresh = false): Promise<{ balance: number; openCost: number; budget: number; at: number | null; scanning: boolean; error: string | null; rows: TickerFit[] }> {
  if (!alpaca.alpacaConfigured()) throw new Error("Alpaca isn't configured");
  const cap = await optionsCapital().catch(() => null);
  const bal = balance && balance > 0 ? balance : cap?.equity ?? 500;
  const openCost = balance && balance > 0 ? 0 : cap?.openCost ?? 0;
  if (refresh || Date.now() - affordCache.at > AFFORD_TTL_MS) void runAffordScan(Date.now());
  const rows = rankFits(affordCache.rows.map((r) => rateTicker(r, bal, openCost)));
  return { balance: bal, openCost, budget: optionsEntryBudget(bal, openCost), at: affordCache.at || null, scanning: affordCache.running, error: affordCache.error, rows };
}

// ── Lanes ───────────────────────────────────────────────────────────────────

/** Adds any seed lane that isn't there yet (new watchlist tickers get theirs). */
/** Swing backtests before this used the old (too strict) rules. */
const SWING_RULES_V2_AT = Date.parse("2026-12-09T03:00:00Z");

/** Lanes retired by a backtest before the expected-value rule (Dec 18) are re-judged once on that backtest. */
const EV_RULES_AT = Date.parse("2026-12-18T12:00:00Z");

export async function ensureSeeded(): Promise<void> {
  const all = (await db.select().from(optionLanesTable)) as OptionLane[];
  // Guide 03: a backtest that makes money per trade after costs earns a paper test even under the
  // win-rate floor. Lanes retired only for that, with no paper record of their own, get it now.
  for (const l of all) {
    const bt = l.backtest as { at?: number; stats?: LaneStats } | null;
    const paper = l.paper as LaneStats | null;
    if (l.stage !== "retired" || !bt?.stats || (bt.at ?? 0) >= EV_RULES_AT || (paper?.trades ?? 0) > 0) continue;
    const next = nextStage("study", bt.stats, null, null, paramsOf(l).horizon);
    if (next.stage !== "paper") continue;
    await db.update(optionLanesTable).set({ stage: "paper", note: `re-judged on expected value (Dec 18): ${next.why}`, updatedAt: new Date() }).where(eq(optionLanesTable.id, l.id));
    l.stage = "paper";
  }
  // Swing lanes retired under the old rules (15 backtest trades from 30 signals, too strict for
  // one-position-at-a-time swings) get one more study with 60 signals and an 8-trade minimum.
  for (const l of all) {
    if (l.stage === "retired" && paramsOf(l).horizon === "swing" && ((l.backtest as { at?: number } | null)?.at ?? 0) < SWING_RULES_V2_AT) {
      await db.update(optionLanesTable).set({ stage: "study", note: "re-studied: swing rules v2 (60 signals, 8-trade minimum)", updatedAt: new Date() }).where(eq(optionLanesTable.id, l.id));
    }
  }
  const have = new Set(all.map((l) => laneKey(l.underlying, paramsOf(l))));
  for (const s of seedLanes()) {
    if (have.has(laneKey(s.underlying, s.params))) continue;
    await db.insert(optionLanesTable).values({ id: randomUUID(), underlying: s.underlying, params: s.params as any, stage: "study", note: describeLane(s.underlying, s.params) });
  }
}

const paramsOf = (l: OptionLane): LaneParams => clampParams(l.params as Partial<LaneParams>);

/** Backtests the given lanes (default: study lanes, and others older than a week). */
export async function backtestLanes(only?: string[]): Promise<number> {
  try {
    return await backtestLanesInner(only);
  } finally {
    // The option-bar caches only help within one run; between runs they are just memory.
    dayCache.clear();
    swingCache.clear();
  }
}

async function backtestLanesInner(only?: string[]): Promise<number> {
  const lanes = (await db.select().from(optionLanesTable).where(ne(optionLanesTable.stage, "retired"))).filter((l: OptionLane) => {
    if (only) return only.includes(l.id);
    // Tickers off the watchlist aren't re-studied (their lanes are kept for when they come back).
    if (!onWatchlist(l.underlying)) return false;
    const at = (l.backtest as { at?: number } | null)?.at ?? 0;
    return l.stage === "study" || Date.now() - at > 7 * 86_400_000;
  });
  if (!lanes.length) return 0;
  // Group by ticker and horizon so each data set is fetched once.
  const byU = new Map<string, OptionLane[]>();
  for (const l of lanes) {
    const k = `${l.underlying}|${paramsOf(l).horizon}`;
    (byU.get(k) ?? byU.set(k, []).get(k)!).push(l);
  }
  for (const [k, ls] of byU) {
    const [u, horizon] = k.split("|") as [string, Horizon];
    // One ticker's data failing (a rate-limited source) skips that ticker tonight; the rest still get re-tested.
    let sessions: Session[];
    try {
      sessions = horizon === "swing" ? [] : await sessionsFor(u, LAB.backtestSessions, horizon);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.warn(`[options-lab] backtest ${u} ${horizon} skipped tonight: ${msg}`);
      status.lastError = `${u} ${horizon}: ${msg} (skipped; other tickers re-tested)`;
      continue;
    }
    const setups = horizon === "swing" ? await swingSetupsFor(u).catch(() => [] as SwingSetup[]) : [];
    for (const l of ls) {
      const p = paramsOf(l);
      // GenesisFX lanes replay their playbook on the underlying's history (heavier): let the server breathe between lanes.
      if (isGenesisSignal(p.signal)) await new Promise((r) => setImmediate(r));
      const trades =
        horizon === "swing" ? replaySwingLane(setups, p)
        : sessions.map((s) => (isGenesisSignal(p.signal) ? replayGenesisDay(s.history, s.date, s.options, p, u) : replayDay(s.bars, s.options, p, OPTIONS_FIRST_ENTRY_MIN, s.history))).filter((t): t is ReplayTrade => t !== null);
      const stats = laneStats(trades);
      // Which GenesisFX confluences earned the right to block this lane's entries (same proof rules as GenesisFX).
      const tagged = trades.filter((t) => t.tags).map((t) => ({ r: t.r, tags: t.tags as Tags }));
      const confluence = tagged.length ? confluenceStats(tagged) : undefined;
      const paper = (l.paper as LaneStats | null) ?? null;
      await db
        .update(optionLanesTable)
        // Evidence: every replayed trade (real Alpaca option prices) is kept, up to the last 80.
        .set({ backtest: { at: Date.now(), sessions: horizon === "swing" ? setups.length : sessions.length, stats, recent: trades.slice(-80), ...(confluence ? { confluence } : {}) } as any, score: blendedScore(stats, paper), updatedAt: new Date() })
        .where(eq(optionLanesTable.id, l.id));
      // Studies move on as soon as their backtest is in: to Test (paper) if it passes, retired if not.
      if (l.stage === "study") {
        const next = nextStage("study", stats, null, null, horizon);
        await db.update(optionLanesTable).set({ stage: next.stage, note: next.why, updatedAt: new Date() }).where(eq(optionLanesTable.id, l.id));
      }
    }
  }
  status.lastBacktestAt = Date.now();
  return lanes.length;
}

/** Nightly: paper stats, stage changes, breeding, backtests. */
export async function learn(): Promise<{ promoted: number; retired: number; born: number }> {
  await ensureSeeded();
  await backtestLanes();
  const { promoted, retired } = await regrade();
  const born = await breed();
  if (born.length) await backtestLanes(born);
  // New lanes that passed their backtest move to paper today.
  for (const l of (await db.select().from(optionLanesTable).where(inArray(optionLanesTable.id, born.length ? born : ["-"]))) as OptionLane[]) {
    const bt = ((l.backtest as { stats?: LaneStats } | null)?.stats ?? null) as LaneStats | null;
    const next = nextStage("study", bt, null, null, paramsOf(l).horizon);
    await db.update(optionLanesTable).set({ stage: next.stage, note: next.why, updatedAt: new Date() }).where(eq(optionLanesTable.id, l.id));
  }
  status.lastLearnAt = Date.now();
  return { promoted, retired, born: born.length };
}

/**
 * Re-grades every lane on its paper record (no backtest, no new lanes): cheap, so it also runs every
 * two hours in the session, at the same pace the Futures lanes re-grade. Real paper fills outrank the
 * backtest with the Futures bot's weights (realRules.ts: shrink toward the backtest worth 10 trades,
 * promote at 15 real trades and +0.15R, bench when real trades lose).
 */
export async function regrade(): Promise<{ promoted: number; retired: number }> {
  const lanes = (await db.select().from(optionLanesTable)) as OptionLane[];
  const trades = (await db.select().from(optionPaperTradesTable).where(eq(optionPaperTradesTable.status, "closed"))) as OptionPaperTrade[];
  let promoted = 0;
  let retired = 0;
  for (const l of lanes) {
    if (l.stage === "retired") continue;
    const mine = trades.filter((t) => t.laneId === l.id && t.pnlUsd !== null).sort((a, b) => a.day.localeCompare(b.day));
    const rows = mine.map((t) => ({ date: t.day, pnlUsd: t.pnlUsd!, r: rOf(t, paramsOf(l)) }));
    const paper = rows.length ? laneStats(rows) : null;
    const recent = rows.length ? laneStats(rows.slice(-15)) : null;
    const bt = ((l.backtest as { stats?: LaneStats } | null)?.stats ?? null) as LaneStats | null;
    let next = withRealRules(nextStage(l.stage as Stage, bt, paper, recent, paramsOf(l).horizon), rows.map((r) => ({ pnl: r.pnlUsd, r: r.r })), bt?.expectancyR ?? null);
    // The real-results rule can promote on 15 trades and +0.15R; Active also needs the record not to be luck (guide 06).
    if (next.stage === "proven" && l.stage !== "proven" && (paper?.tStat ?? 0) < PROMOTION.paperMinT) {
      next = { stage: "paper", why: `${next.why}; but t = ${(paper?.tStat ?? 0).toFixed(2)} over ${paper?.days ?? 0} days (needs ${PROMOTION.paperMinT}): could still be luck, still testing` };
    }
    if (next.stage !== l.stage) {
      if (next.stage === "proven") promoted++;
      if (next.stage === "retired") retired++;
      notifyAdmins({ level: next.stage === "proven" ? "info" : "info", title: `Options lab: ${describeLane(l.underlying, paramsOf(l))} → ${STAGE_LABEL[next.stage]}`, body: next.why, dedupeKey: `lab-stage:${l.id}:${next.stage}`, nySessionOnly: true });
    }
    await db.update(optionLanesTable).set({ stage: next.stage, paper: paper as any, score: blendedScore(bt, paper), note: next.why, updatedAt: new Date() }).where(eq(optionLanesTable.id, l.id));
  }
  await refreshCalibration().catch((e) => logger.warn(`[options-lab] calibration: ${e instanceof Error ? e.message : String(e)}`));
  return { promoted, retired };
}

function rOf(t: OptionPaperTrade, p: LaneParams): number {
  const risk = (t.entryPrice ?? 0) * 100 * t.qty * (p.slPct / 100);
  return risk > 0 && t.pnlUsd !== null ? t.pnlUsd / risk : 0;
}

/** Children of the best lanes (one parameter moved), up to the population cap. */
async function breed(): Promise<string[]> {
  const lanes = (await db.select().from(optionLanesTable)) as OptionLane[];
  const active = lanes.filter((l) => l.stage !== "retired");
  const room = Math.min(LAB.childrenPerNight, LAB.maxActive - active.length);
  if (room <= 0) return [];
  const seen = new Set(lanes.map((l) => laneKey(l.underlying, paramsOf(l))));
  // 0DTE is the priority: its two best lanes breed every night, plus the best day-trade and swing lanes.
  const ranked = active.filter((l) => (l.score ?? 0) > 0).sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
  const parents = [...ranked.filter((l) => paramsOf(l).horizon === "0dte").slice(0, 2), ...(["day", "swing"] as const).flatMap((h) => ranked.filter((l) => paramsOf(l).horizon === h).slice(0, 1))];
  const born: string[] = [];
  for (let i = 0; born.length < room && i < room * 6 && parents.length; i++) {
    const parent = parents[i % parents.length]!;
    const child = mutate(paramsOf(parent));
    const key = laneKey(parent.underlying, child);
    if (seen.has(key)) continue;
    seen.add(key);
    const id = randomUUID();
    await db.insert(optionLanesTable).values({ id, underlying: parent.underlying, params: child as any, stage: "study", generation: parent.generation + 1, parentId: parent.id, note: describeLane(parent.underlying, child) });
    born.push(id);
  }
  return born;
}

/** The lane a live desk should follow: the highest-scoring proven lane on a horizon (0DTE by default). */
export async function bestProvenLane(horizon: Horizon = "0dte", underlying?: string, signal?: "orb"): Promise<{ id: string; underlying: string; params: LaneParams; score: number } | null> {
  const proven = (await db.select().from(optionLanesTable).where(eq(optionLanesTable.stage, "proven")).orderBy(desc(optionLanesTable.score))) as OptionLane[];
  const l = proven.find((x) => paramsOf(x).horizon === horizon && (!underlying || x.underlying === underlying) && (!signal || paramsOf(x).signal === signal));
  return l ? { id: l.id, underlying: l.underlying, params: paramsOf(l), score: l.score ?? 0 } : null;
}

/**
 * Day-trade and swing signals from PROVEN lanes in the last day, for the
 * Robinhood options desk to plan around (its Thesis agent). 0DTE is left to
 * the live 0DTE desk, which follows the best proven 0DTE lane directly.
 */
export async function provenLabSignals(sinceMs = 24 * 3_600_000): Promise<Array<{ ticker: string; side: "call" | "put"; horizon: Horizon; holdDays: number; spot: number; tpPct: number; slPct: number; lane: string }>> {
  const proven = ((await db.select().from(optionLanesTable).where(eq(optionLanesTable.stage, "proven"))) as OptionLane[]).filter((l) => paramsOf(l).horizon !== "0dte");
  if (!proven.length) return [];
  const byId = new Map(proven.map((l) => [l.id, l]));
  const trades = (await db.select().from(optionPaperTradesTable).where(inArray(optionPaperTradesTable.laneId, proven.map((l) => l.id))).orderBy(desc(optionPaperTradesTable.openedAt)).limit(40)) as OptionPaperTrade[];
  return trades
    .filter((t) => t.contract !== "-" && Date.now() - t.openedAt.getTime() < sinceMs && Number((t.features as { spot?: number } | null)?.spot) > 0)
    .map((t) => {
      const l = byId.get(t.laneId)!;
      const p = paramsOf(l);
      return { ticker: t.underlying, side: t.side as "call" | "put", horizon: p.horizon, holdDays: p.horizon === "swing" ? p.holdDays : 1, spot: Number((t.features as { spot: number }).spot), tpPct: p.tpPct, slPct: p.slPct, lane: describeLane(l.underlying, p) };
    });
}

let readinessCache: { at: number; value: Record<Horizon, Readiness> } | null = null;
/** Drop the cached record, e.g. after the owner changes the Options evaluation thresholds. */
export function clearReadinessCache(): void {
  readinessCache = null;
}

/**
 * Live-unlock check per horizon, on the paper record (liveReadiness.ts).
 * Every proven lane of the horizon together, over the last 7 days at most.
 */
export async function liveReadiness(fresh = false): Promise<Record<Horizon, Readiness>> {
  if (!fresh && readinessCache && Date.now() - readinessCache.at < 5 * 60_000) return readinessCache.value;
  // The record is every lane the lab is trading on paper now (paper and proven), so it builds day by day
  // from the first paper trade. Live still needs at least one proven lane, and the live desks trade only those.
  const lanes = ((await db.select().from(optionLanesTable).where(inArray(optionLanesTable.stage, ["paper", "proven"]))) as OptionLane[]).sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
  const out = {} as Record<Horizon, Readiness>;
  // The owner can tighten (or slightly loosen, down to a floor) each horizon's standards.
  const standards = optionsStandards((await getBotRules("options").catch(() => null))?.values ?? {});
  for (const h of ["0dte", "day", "swing"] as const) {
    const mine = lanes.filter((l) => paramsOf(l).horizon === h);
    const pool = mine;
    const counts = { paper: mine.filter((l) => l.stage === "paper").length, proven: mine.filter((l) => l.stage === "proven").length };
    const byId = new Map(pool.map((l) => [l.id, l]));
    const rows = pool.length ? ((await db.select().from(optionPaperTradesTable).where(inArray(optionPaperTradesTable.laneId, pool.map((l) => l.id)))) as OptionPaperTrade[]) : [];
    // The record is the last 7 days at most (RECORD_DAYS_MAX).
    const since = Date.now() - RECORD_DAYS_MAX * 86_400_000;
    const recent = rows.filter((t) => t.openedAt.getTime() >= since);
    const closed = recent.filter((t) => t.status === "closed" && t.pnlUsd !== null).map((t) => ({ date: t.day, pnlUsd: t.pnlUsd!, r: rOf(t, paramsOf(byId.get(t.laneId)!)) }));
    // Entries actually sent to the broker (not "no contract under the cap" or projection skips).
    const sent = recent.filter((t) => t.entryOrderId);
    const filled = sent.filter((t) => t.entryPrice !== null).length;
    const r = assessReadiness(h, closed, { attempted: sent.length, filled }, standards[h], counts);
    if (!pool.length) r.summary = `${r.summary.split(":")[0]}: live locked. No ${HORIZON_LABEL[h]} lane is paper trading yet: lanes must pass their backtest first (the lab re-tests every night after the close).`;
    out[h] = r;
  }
  readinessCache = { at: Date.now(), value: out };
  return out;
}

/**
 * Evidence for one backtest trade: the trade as replayed plus the real option
 * bars it was replayed on (Alpaca history), for the chart in the app.
 */
export async function backtestEvidence(laneId: string, index: number): Promise<{ lane: string; trade: ReplayTrade; bars: Bar5[]; timeframe: "5Min" | "1Day" } | null> {
  const [l] = (await db.select().from(optionLanesTable).where(eq(optionLanesTable.id, laneId))) as OptionLane[];
  if (!l) return null;
  const list = ((l.backtest as { recent?: ReplayTrade[] } | null)?.recent ?? []) as ReplayTrade[];
  const trade = list[index];
  if (!trade) return null;
  const p = paramsOf(l);
  const swing = p.horizon === "swing";
  const start = swing ? new Date(Date.parse(`${trade.date}T00:00:00Z`) - 3 * 86_400_000).toISOString() : `${trade.date}T13:00:00Z`;
  const end = swing ? new Date(Date.parse(`${trade.exitDate ?? trade.date}T23:00:00Z`) + 3 * 86_400_000).toISOString() : `${trade.date}T21:15:00Z`;
  const tf = swing ? "1Day" : "5Min";
  const bars = ((await alpaca.optionBars([trade.contract], start, end, tf))[trade.contract] ?? []) as Bar5[];
  return { lane: describeLane(l.underlying, p), trade, bars, timeframe: tf };
}

/**
 * The paper record as a performance report (report.ts): since the last capital reset, by
 * horizon and by ticker.
 */
export async function labReport(): Promise<Report & { byTicker: Report["byGroup"]; since: string | null; calibration: Record<string, unknown> }> {
  const cap = await optionsCapital().catch(() => null);
  const lanes = new Map(((await db.select().from(optionLanesTable)) as OptionLane[]).map((l) => [l.id, l]));
  const closed = ((await db.select().from(optionPaperTradesTable).where(eq(optionPaperTradesTable.status, "closed"))) as OptionPaperTrade[])
    .filter((t) => t.pnlUsd !== null && (!cap || t.openedAt.getTime() >= cap.since.getTime()));
  const rows = closed.map((t) => {
    const l = lanes.get(t.laneId);
    const p = l ? paramsOf(l) : clampParams({});
    return { day: nyDate((t.closedAt ?? t.openedAt).getTime()), pnlUsd: t.pnlUsd!, r: rOf(t, p), horizon: HORIZON_LABEL[p.horizon], ticker: t.underlying };
  });
  const start = cap?.startUsd ?? 1000;
  const main = performanceReport(rows.map((r) => ({ ...r, group: r.horizon })), start);
  const byTicker = performanceReport(rows.map((r) => ({ ...r, group: r.ticker })), start).byGroup;
  if (Date.now() - calibAt > 2 * 3_600_000) await refreshCalibration().catch(() => undefined);
  return { ...main, byTicker, since: cap ? cap.since.toISOString() : null, calibration: Object.fromEntries(calib) };
}

/** Force-close one open lab trade at market; the exit pass records the fill and P&L. */
export async function forceCloseLabTrade(id: string): Promise<void> {
  const [t] = (await db.select().from(optionPaperTradesTable).where(eq(optionPaperTradesTable.id, id))) as OptionPaperTrade[];
  if (!t || t.status !== "open" || t.entryPrice === null) throw new Error("Open options trade not found");
  if (t.exitOrderId) throw new Error("Already exiting");
  const o = await alpaca.closePosition(t.contract);
  await db.update(optionPaperTradesTable).set({ exitOrderId: o.id, exitReason: "force-closed by admin" }).where(eq(optionPaperTradesTable.id, t.id));
}

/** Open lab trades with a current price, for the Trades & P&L card. */
export async function openLabTrades(): Promise<Array<{ t: OptionPaperTrade; bid: number | null; mid: number | null }>> {
  const open = ((await db.select().from(optionPaperTradesTable).where(eq(optionPaperTradesTable.status, "open"))) as OptionPaperTrade[]).filter((t) => t.entryPrice !== null);
  if (!open.length || !alpaca.alpacaConfigured()) return open.map((t) => ({ t, bid: null, mid: null }));
  const q = await alpaca.latestQuotes(open.map((t) => t.contract)).catch(() => ({}) as Record<string, { bid: number; ask: number }>);
  return open.map((t) => {
    const x = q[t.contract];
    return { t, bid: x ? x.bid : null, mid: x && x.bid > 0 && x.ask > 0 ? (x.bid + x.ask) / 2 : null };
  });
}

/** Simulated bid/ask spread around the SPX model price (3% each side, min $0.05). */
const SPX_HALF_SPREAD = (px: number) => Math.max(0.05, px * 0.03);

/** Modeled SPXW 0DTE chain for today: strikes within ±2% of live SPX, priced with VIX-implied vol. */
async function spxModelChain(side: "call" | "put", now: number): Promise<alpaca.ChainQuote[]> {
  const today = nyDate(now);
  const bars = await liveBars("SPX", now);
  const spot = bars[bars.length - 1]?.c;
  const vix = await vixFor(today);
  if (!spot || !vix) return [];
  const m = nyMinutes(now);
  const out: alpaca.ChainQuote[] = [];
  const lo = Math.floor((spot * 0.98) / SPX_STRIKE_STEP) * SPX_STRIKE_STEP;
  for (let k = lo; k <= spot * 1.02; k += SPX_STRIKE_STEP) {
    const mid = spxModelPrice(side, spot, k, m, vix);
    if (mid < 0.05) continue;
    out.push({ symbol: spxwSymbol(today, side, k), strike: k, type: side, bid: Math.max(0.01, mid - SPX_HALF_SPREAD(mid)), ask: mid + SPX_HALF_SPREAD(mid), mid, iv: (vix / 100) * 1, delta: null, theta: null, at: now });
  }
  return out;
}

/** Modeled quote for one SPXW contract right now. */
async function spxModelQuote(contract: string, now: number): Promise<{ bid: number; ask: number; at: number } | null> {
  const occ = alpaca.parseOcc(contract);
  if (!occ) return null;
  const bars = await liveBars("SPX", now);
  const spot = bars[bars.length - 1]?.c;
  const vix = await vixFor(occ.expiry);
  if (!spot || !vix) return null;
  const mid = spxModelPrice(occ.type, spot, occ.strike, nyMinutes(now), vix);
  return { bid: Math.max(0, mid - SPX_HALF_SPREAD(mid)), ask: mid + SPX_HALF_SPREAD(mid), at: now };
}

// ── Paper trading ───────────────────────────────────────────────────────────

const todayBars = new Map<string, { at: number; bars: Bar5[] }>();

async function liveBars(underlying: string, now: number): Promise<Bar5[]> {
  const hit = todayBars.get(underlying);
  if (hit && now - hit.at < 20_000) return hit.bars;
  const date = nyDate(now);
  const bars = isSpx(underlying)
    ? sessionBars((await yahooChart("^GSPC", "5m", "1d")).filter((b) => nyDate(b.t) === date))
    : sessionBars(await alpaca.stockBars(underlying, `${date}T13:00:00Z`, new Date(now).toISOString()));
  todayBars.set(underlying, { at: now, bars });
  return bars;
}

const histBars = new Map<string, { at: number; bars: Bar5[] }>();
/** Regular-session 5m history (about 7 weeks) for GenesisFX lanes, refreshed every minute. */
async function historyBars(underlying: string, now: number): Promise<Bar5[]> {
  const hit = histBars.get(underlying);
  if (hit && now - hit.at < 55_000) return hit.bars;
  const raw = isSpx(underlying)
    ? await yahooChart("^GSPC", "5m", "60d")
    : await alpaca.stockBars(underlying, new Date(now - 50 * 86_400_000).toISOString(), new Date(now).toISOString());
  const bars = sessionBars(raw).slice(-GENESIS_HISTORY_BARS);
  histBars.set(underlying, { at: now, bars });
  if (histBars.size > 80) histBars.delete(histBars.keys().next().value!);
  return bars;
}

let entryBusy = false;
/**
 * Why lanes didn't trade, counted per scan and logged every 10 minutes in the session
 * ("[options-lab] funnel: …"), so a quiet bot always says where its lanes stop.
 */
const funnel = new Map<string, number>();
let funnelLoggedAt = 0;
const countSkip = (reason: string) => funnel.set(reason, (funnel.get(reason) ?? 0) + 1);
function logFunnel(now: number, lanes: number): void {
  if (now - funnelLoggedAt < 10 * 60_000) return;
  funnelLoggedAt = now;
  const top = [...funnel.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, v]) => `${k} ×${v}`).join(" | ");
  logger.info(`[options-lab] funnel (10 min, ${lanes} lanes on the watchlist): ${top || "no scans"}`);
  funnel.clear();
}
/** Short label for a recorded skip ("too big for the account: $…" → "too big for the account"). */
const skipLabel = (why: string) => why.replace(/^skipped:\s*/, "").split(/[:(]/)[0]!.replace(/\d+(\.\d+)?%?/g, "N").trim().slice(0, 60);
let exitBusy = false;

/** Trading minutes from today's close to an expiry's close (weekdays only). */
function minutesAfterClose(day: string, expiry: string): number {
  let n = 0;
  const d = new Date(`${day}T12:00:00Z`);
  while (d.toISOString().slice(0, 10) < expiry) {
    d.setUTCDate(d.getUTCDate() + 1);
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) n++;
  }
  return n * 390;
}

/** Weekdays from a to b (a excluded). */
function tradingDaysBetween(a: string, b: string): number {
  return Math.round(minutesAfterClose(a, b) / 390);
}

type Pick = alpaca.ChainQuote;
/**
 * How far out of the money a contract may be (% of the share price), even when
 * it's all the account can afford. Judged on the strike, not delta: delta
 * swings with momentum and IV, the distance the stock has to travel doesn't.
 */
export const MAX_OTM_PCT = { intraday: 2.5, swing: 6 } as const;
const nearest = (ch: Pick[], side: "call" | "put", spot: number, cap: number, band: number, maxOtmPct: number = MAX_OTM_PCT.intraday) =>
  ch
    .filter((c) => c.ask >= MIN_ENTRY_PRICE && c.ask <= affordableCap(cap) && (side === "call" ? c.strike >= spot - band : c.strike <= spot + band) && (Math.abs(c.strike - spot) / spot) * 100 <= maxOtmPct)
    .sort((a, b) => Math.abs(a.strike - spot) - Math.abs(b.strike - spot))[0];

const oiCache = new Map<string, { at: number; oi: Map<number, number> }>();
/** Open interest by strike (cached 30 min; it only updates once a day). Empty for SPX's modeled chain or on error. */
async function oiFor(underlying: string, expiry: string, side: "call" | "put"): Promise<Map<number, number>> {
  if (isSpx(underlying)) return new Map();
  const k = `${underlying}|${expiry}|${side}`;
  const hit = oiCache.get(k);
  if (hit && Date.now() - hit.at < 30 * 60_000) return hit.oi;
  const oi = await alpaca.openInterest(underlying, expiry, side).catch(() => new Map<number, number>());
  oiCache.set(k, { at: Date.now(), oi });
  if (oiCache.size > 300) oiCache.delete(oiCache.keys().next().value!);
  return oi;
}

/**
 * Strike by liquidity (liquidity.ts): the next swing high / resistance for a
 * call (low / support for a put) that's a high-probability reach before the
 * time stop, and the affordable strike between price and it. No such target →
 * a skip with the reason.
 */
function liquidityPick(
  ch: Pick[],
  side: "call" | "put",
  spot: number,
  cap: number,
  hist: Bar5[],
  minutesLeft: number,
  p: LaneParams,
  oi: Map<number, number> | undefined,
  fallbackStop?: number,
): { pick?: Pick; plan?: StrikePlan; skip?: string } {
  const afford = ch.filter((c) => c.ask >= MIN_ENTRY_PRICE && c.ask <= affordableCap(cap) && (Math.abs(c.strike - spot) / spot) * 100 <= 5);
  if (!afford.length) return {};
  const signal = hist[hist.length - 1];
  const sp = planStrike({
    history: hist,
    spot,
    side,
    // Each strike with its Greeks: the model picks the best expected value.
    strikes: afford.map((c) => ({ strike: c.strike, ask: c.ask, delta: c.delta, gamma: c.gamma ?? null, theta: c.theta, iv: c.iv })),
    minutesLeft,
    fallbackStop,
    evidence: signal ? tapeEvidence(hist, signal) : undefined,
    oi,
    tpPct: p.tpPct,
    slPct: p.slPct,
  });
  if ("skip" in sp) return { skip: `skipped: ${sp.skip}` };
  return { pick: afford.find((c) => c.strike === sp.strike), plan: sp };
}

/**
 * The most a contract may cost: the lane's price cap, or what the account can
 * spend on one entry right now if that's less. Picking under this (instead of
 * picking at the cap and then skipping "too big for the account") takes the
 * nearest strike the account can actually buy, one step further out.
 */
function affordableCap(cap: number): number {
  if (!capRun) return cap;
  return Math.min(cap, optionsEntryBudget(capRun.equity, capRun.openCost) / (100 * LAB.qty));
}

/** Starting capital for the lab (e.g. $500): equity and money tied up this run. Null = no cap. */
let capRun: { equity: number; openCost: number } | null = null;

/**
 * The guide checks that need outside data, after a contract is picked:
 *   earnings or a large ex-dividend inside the hold (eventRules.ts),
 *   IV rank at the top of the ticker's year (once 60 days are stored),
 *   page 1/3: the contract's value across the market's own distribution (its chain) against a
 *   lognormal at the stock's realized volatility; skipped only when clearly rich.
 * Missing data leaves its check out; what was found is kept on the trade.
 */
async function guideChecks(x: {
  underlying: string; horizon: Horizon; holdDays: number; side: "call" | "put"; pick: Pick | undefined; chain: Pick[];
  spot: number; target: number | null; rv: number | null; years: number; day: string; expiry: string;
}): Promise<{ skip?: string; features: Record<string, unknown> }> {
  if (!x.pick) return { features: {} };
  const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
  const holdEnd = addDays(x.day, Math.ceil((x.holdDays * 7) / 5));
  const lastDay = x.horizon === "swing" && holdEnd < x.expiry ? holdEnd : x.expiry;
  const [earnings, divs, iv] = await Promise.all([
    nextEarnings(x.underlying).catch(() => null),
    upcomingDividends(x.underlying).catch(() => [] as Array<{ exDate: string; amount: number }>),
    ivStatsFor(x.underlying, x.spot).catch(() => null),
  ]);
  const dist = !isSpx(x.underlying) && x.rv && x.rv > 0 ? distributionEdge({ quotes: x.chain, side: x.side, strike: x.pick.strike, ask: x.pick.ask, spot: x.spot, sigma: x.rv, years: x.years, target: x.target }) : null;
  const skip = earningsBlock(x.horizon, x.day, lastDay, earnings) ?? dividendBlock(x.side, x.day, lastDay, x.spot, divs) ?? ivBlock(iv) ?? tooRich(dist);
  return {
    skip: skip ? `skipped: ${skip}` : undefined,
    features: {
      events: { earnings: earnings ?? "none known", holdTo: lastDay, dividends: divs.filter((d) => d.exDate > x.day && d.exDate <= lastDay) },
      ...(iv ? { ivRank: { rank: iv.rank, percentile: iv.percentile, iv30: iv.ivNow, days: iv.days } } : {}),
      ...(dist ? { distribution: { edge: round2(dist.edge), model: round2(dist.model), market: round2(dist.market), qTarget: dist.qTarget, pTarget: dist.pTarget, valueRatio: dist.valueRatio === null ? null : round2(dist.valueRatio), note: dist.note } } : {}),
    },
  };
}

const costGate = (pick: { bid: number; ask: number } | undefined, pTp: number | null | undefined, p: { tpPct: number; slPct: number }, c: { ratio: number; trusted: boolean } | undefined) => costGateFees(pick, pTp, p, c, COST.feesUsd / 2);
const laneKelly = (l: { backtest: unknown; paper: unknown }, p: { tpPct: number; slPct: number }, premium: number, equity: number) => laneKellyMax(l, p, premium, equity, LAB.maxQty);
const round2 = (x: number) => Math.round(x * 100) / 100;

async function recordEntry(l: OptionLane, p: LaneParams, day: string, side: "call" | "put", pick: Pick | undefined, features: Record<string, unknown>, why: string, skip?: string): Promise<void> {
  const id = randomUUID();
  // The lane's stat card as it stood at entry, kept with the trade (tradeBasis.ts).
  features = { ...features, basis: optionLaneBasis(l, why) };
  // Guide 08: lanes on test buy one contract (evidence, not bets); Active lanes size at half Kelly
  // from their record, and none at all when the record shows no edge.
  let qty: number = LAB.qty;
  if (pick && !skip) {
    const k = laneKelly(l, p, pick.ask, capRun?.equity ?? 0);
    if (k) features = { ...features, kelly: { p: k.pWin, b: k.b, full: round2(k.full), half: round2(k.stake), exact: round2(k.exact) } };
    if (l.stage === "proven" && k) {
      if (k.full <= 0) skip = `skipped: Kelly says no edge on the record (p ${Math.round(k.pWin * 100)}%, b ${k.b.toFixed(2)})`;
      else qty = Math.max(1, Math.min(LAB.maxQty, k.contracts));
    }
  }
  if (pick && !skip && capRun) {
    const budget = optionsEntryBudget(capRun.equity, capRun.openCost);
    const each = pick.ask * 100;
    qty = Math.max(1, Math.min(qty, Math.floor(budget / each)));
    const cost = each * qty;
    if (cost > budget) skip = `too big for the account: $${cost.toFixed(0)} for 1 contract, budget $${budget.toFixed(0)} (account $${capRun.equity.toFixed(0)}, $${capRun.openCost.toFixed(0)} in open contracts)`;
    else capRun.openCost += cost;
  }
  const label = HORIZON_LABEL[p.horizon];
  if (!pick || skip) countSkip(`entry: ${skipLabel(skip ?? `no ${side} under the price cap`)}`);
  else countSkip("entry: order sent");
  if (!pick || skip) {
    await db.insert(optionPaperTradesTable).values({ id, laneId: l.id, day, underlying: l.underlying, contract: pick?.symbol ?? "-", side, status: "failed", exitReason: skip ?? `no ${side} at or under $${p.priceCap.toFixed(2)}`, features: features as any });
    return;
  }
  if (isModelContract(pick.symbol)) {
    // SPX: no index option data or fills on Alpaca, so the fill is simulated at the modeled ask.
    await db.insert(optionPaperTradesTable).values({ id, laneId: l.id, day, underlying: l.underlying, contract: pick.symbol, side, qty, status: "open", entryOrderId: "model", entryPrice: pick.ask, features: { ...features, model: true } as any });
    notifyAdmins({ level: "info", title: `Paper ${label} buy (model): ${pick.symbol} @ $${pick.ask.toFixed(2)}`, body: `${describeLane(l.underlying, p)}. ${why}`, email: process.env.ALPACA_LAB_EMAIL_EACH === "true", dedupeKey: `lab-buy:${id}`, nySessionOnly: true });
    return;
  }
  try {
    const o = await alpaca.placeOrder({ symbol: pick.symbol, qty, side: "buy", limitPrice: pick.ask, clientId: `lab-${id}` });
    await db.insert(optionPaperTradesTable).values({ id, laneId: l.id, day, underlying: l.underlying, contract: pick.symbol, side, qty, status: "open", entryOrderId: o.id, entryPrice: o.filledAvgPrice, features: features as any });
    notifyAdmins({ level: "info", title: `Paper ${label} buy: ${qty > 1 ? `${qty}× ` : ""}${pick.symbol} @ ≤$${pick.ask.toFixed(2)}`, body: `${describeLane(l.underlying, p)}. ${why}`, email: process.env.ALPACA_LAB_EMAIL_EACH === "true", dedupeKey: `lab-buy:${id}`, nySessionOnly: true });
  } catch (err) {
    await db.insert(optionPaperTradesTable).values({ id, laneId: l.id, day, underlying: l.underlying, contract: pick.symbol, side, status: "failed", exitReason: (err instanceof Error ? err.message : String(err)).slice(0, 200), features: features as any });
  }
}

/**
 * Every minute in the session. 0DTE and day lanes: the first fresh ORB signal
 * of the day (0DTE on expiry days only). Swing lanes: the daily chart at
 * 15:45, one position per lane at a time.
 */
export async function paperEntries(now = Date.now()): Promise<void> {
  if (entryBusy || !alpaca.alpacaConfigured()) return;
  const { minutes, weekday } = nyClock(new Date(now));
  const swingTime = minutes >= LAB.swingEntryMin && minutes < LAB.flattenMin;
  // Entries from OPTIONS_FIRST_ENTRY_MIN (9:45 ET by default).
  if (weekday < 1 || weekday > 5 || minutes < OPTIONS_FIRST_ENTRY_MIN || (minutes > 14 * 60 + 30 && !swingTime)) return;
  entryBusy = true;
  try {
    const day = nyDate(now);
    if (status.scanDay !== day) {
      status.scanDay = day;
      status.scansToday = 0;
    }
    status.scansToday++;
    status.lastEntryScanAt = now;
    if (now - calibAt > 2 * 3_600_000) await refreshCalibration().catch(() => undefined);
    // Only tickers on the bot watchlist take new trades.
    const staged = (await db.select().from(optionLanesTable).where(inArray(optionLanesTable.stage, ["paper", "proven"]))) as OptionLane[];
    const all = staged.filter((l) => onWatchlist(l.underlying));
    if (!all.length) {
      countSkip(staged.length ? `no paper/proven lane on a watchlist ticker (${staged.length} lanes off the watchlist)` : "no lane at the paper or proven stage");
      logFunnel(now, 0);
      return;
    }
    // With starting capital, lanes share one account: proven lanes first, then 0DTE (the priority), then by score.
    const rank = (l: OptionLane) => (l.stage === "proven" ? 0 : 2) + (paramsOf(l).horizon === "0dte" ? 0 : 1);
    const lanes = [...all].sort((a, b) => rank(a) - rank(b) || (b.score ?? 0) - (a.score ?? 0));
    const cap = await optionsCapital().catch(() => null);
    capRun = cap ? { equity: cap.equity, openCost: cap.openCost } : null;
    // A lane's day is used up only by a trade that actually went in. A skip (budget, no contract
    // under the cap, low reach chance) or an unfilled order used to end the lane's day too, which
    // is why the lab stopped after its first couple of trades. Now the lane waits for its next
    // fresh breakout candle after the failed try.
    const todays = (await db.select({ laneId: optionPaperTradesTable.laneId, status: optionPaperTradesTable.status, openedAt: optionPaperTradesTable.openedAt, entryOrderId: optionPaperTradesTable.entryOrderId, exitReason: optionPaperTradesTable.exitReason }).from(optionPaperTradesTable).where(eq(optionPaperTradesTable.day, day))) as Array<{ laneId: string; status: string; openedAt: Date; entryOrderId: string | null; exitReason: string | null }>;
    const tradedToday = new Set(todays.filter((r) => r.status !== "failed").map((r) => r.laneId));
    const lastFailMin = new Map<string, number>();
    for (const r of todays) if (r.status === "failed") lastFailMin.set(r.laneId, Math.max(lastFailMin.get(r.laneId) ?? 0, nyMinutes(r.openedAt.getTime())));
    // Broker failures (an order rejected or not filled) are capped at 3 a day so a lane can't spam
    // the account. Passes on a signal (a filter said no, nothing sent) are counted apart, with a
    // higher cap: they used to burn the 3 tries and end the lane's day before any order went out.
    const failsToday = new Map<string, number>();
    const skipsToday = new Map<string, number>();
    for (const r of todays) {
      if (r.status !== "failed") continue;
      const pass = !r.entryOrderId && /^(skipped|too big|no )/.test(r.exitReason ?? "");
      const m = pass ? skipsToday : failsToday;
      m.set(r.laneId, (m.get(r.laneId) ?? 0) + 1);
    }
    const openLanes = new Set(((await db.select({ laneId: optionPaperTradesTable.laneId }).from(optionPaperTradesTable).where(eq(optionPaperTradesTable.status, "open"))) as Array<{ laneId: string }>).map((r) => r.laneId));
    const chains = new Map<string, alpaca.ChainQuote[]>();
    const chainFor = async (u: string, expiry: string, side: "call" | "put") => {
      const ck = `${u}:${expiry}:${side}`;
      const ch = chains.get(ck) ?? (isSpx(u) ? await spxModelChain(side, now) : await alpaca.chain(u, expiry, side).catch(() => [] as alpaca.ChainQuote[]));
      chains.set(ck, ch);
      return ch;
    };
    const dailyCache = new Map<string, Bar5[]>();
    for (const l of lanes) {
      if (tradedToday.has(l.id)) {
        countSkip("already traded today");
        continue;
      }
      const p = paramsOf(l);
      if (p.horizon === "swing") {
        if (!swingTime || openLanes.has(l.id)) {
          countSkip(openLanes.has(l.id) ? "swing: position open" : "swing: checks at 15:45 ET");
          continue;
        }
        const daily = dailyCache.get(l.underlying) ?? (await dailyBars(l.underlying, new Date(now).toISOString()).catch(() => [] as Bar5[]));
        dailyCache.set(l.underlying, daily);
        const last = daily.length - 1;
        if (last < 0 || nyDate(daily[last]!.t) !== day) continue;
        const sig = swingSignal(daily, last);
        if (!sig) {
          countSkip("swing: no 20-day breakout");
          continue;
        }
        tradedToday.add(l.id);
        const expiry = swingExpiry(day);
        const pick = nearest(await chainFor(l.underlying, expiry, sig.side), sig.side, sig.price, p.priceCap, sig.price * 0.005, MAX_OTM_PCT.swing);
        // Options guide (optionsMath.ts): don't overpay the seller's volatility premium; write down breakeven / max loss / odds.
        const rvSwing = realizedVol(daily.slice(Math.max(0, last - OPTIONS_RULES.rvDays), last + 1).map((b) => b.c), 252);
        const pcSwing = pick ? buyerPremiumCheck(pick.iv, rvSwing) : null;
        const ticketSwing = pick ? entryTicket({ type: sig.side, spot: sig.price, strike: pick.strike, premium: pick.ask, iv: pick.iv, years: calendarDaysBetween(day, expiry) / 365 }) : null;
        const emSwing = pick?.iv ? sig.price * pick.iv * Math.sqrt(calendarDaysBetween(day, expiry) / 365) : null;
        const wSwing = await wallsFor(l.underlying, expiry, sig.side, sig.price, emSwing ? sig.price + (sig.side === "call" ? emSwing : -emSwing) : null);
        const features = {
          horizon: "swing",
          ...wSwing.features,
          expiry,
          dte: calendarDaysBetween(day, expiry),
          spot: sig.price,
          ...(ticketSwing ? { ticket: ticketSwing, realizedVol: rvSwing, vrp: pcSwing?.vrp ?? null, premiumCheck: pcSwing?.reason } : {}),
          ...(pick ? { strike: pick.strike, distancePct: ((pick.strike - sig.price) / sig.price) * 100, bid: pick.bid, ask: pick.ask, spreadPct: pick.mid > 0 ? ((pick.ask - pick.bid) / pick.mid) * 100 : null, iv: pick.iv, delta: pick.delta, theta: pick.theta } : {}),
        };
        const cSwing = costGate(pick, null, p, undefined);
        const gSwing = await guideChecks({ underlying: l.underlying, horizon: "swing", holdDays: p.holdDays, side: sig.side, pick, chain: await chainFor(l.underlying, expiry, sig.side), spot: sig.price, target: null, rv: rvSwing, years: calendarDaysBetween(day, expiry) / 365, day, expiry });
        Object.assign(features, cSwing.features, gSwing.features);
        await recordEntry(l, p, day, sig.side, pick, features, `${l.underlying} closed ${sig.side === "call" ? "above its 20-day high" : "below its 20-day low"} with the ${SWING.trendEma}-day trend; ${expiry} expiry.`, pcSwing && !pcSwing.ok ? `skipped: ${pcSwing.reason}` : !wSwing.read.ok ? `skipped: ${wSwing.read.reason}` : !cSwing.ok ? `skipped: ${cSwing.reason}` : gSwing.skip);
        continue;
      }
      // 0DTE and day trades: opening-range breakout.
      if (p.horizon === "0dte" && !isExpiryDay(l.underlying, day)) {
        countSkip("0DTE: not an expiry day for the ticker");
        continue;
      }
      if (minutes > p.cutoffMin) {
        countSkip("past the lane's entry cutoff");
        continue;
      }
      if ((failsToday.get(l.id) ?? 0) >= LAB.maxRetriesPerDay) {
        countSkip("used today's order retries");
        continue;
      }
      if ((skipsToday.get(l.id) ?? 0) >= LAB.maxSkipsPerDay) {
        countSkip("passed on today's signals");
        continue;
      }
      const failedAt = lastFailMin.get(l.id);
      if (isGenesisSignal(p.signal)) {
        await genesisEntry(l, p, day, now, minutes, Math.max(OPTIONS_FIRST_ENTRY_MIN, failedAt !== undefined ? failedAt + 1 : 0), chainFor);
        continue;
      }
      const bars = (await liveBars(l.underlying, now)).filter((b) => b.t + 300_000 <= now);
      // After a failed try, only a breakout candle closing after it counts. The breakout's
      // own candle must be backed by volume and a strong close (flow.ts); Greeks never decide.
      const hist = await historyBars(l.underlying, now).catch(() => bars);
      const sig = confirmedOrb(bars, hist, p, Math.max(OPTIONS_FIRST_ENTRY_MIN, failedAt !== undefined ? failedAt + 1 : 0));
      if (!sig) {
        countSkip(bars.length ? "ORB: no confirmed breakout yet" : "ORB: no price bars (data source)");
        continue;
      }
      // Only act on a fresh signal (its candle closed in the last 10 minutes).
      if (now - (bars[sig.index]!.t + 300_000) > 10 * 60_000) {
        countSkip("ORB: breakout older than 10 min");
        continue;
      }
      tradedToday.add(l.id);
      const expiry = p.horizon === "0dte" ? day : nextExpiry(l.underlying, day);
      const cap = p.horizon === "0dte" ? Math.min(p.priceCap, MAX_ENTRY_PRICE) : p.priceCap;
      // Strike aimed at the next liquidity pool; the opening range's far edge is the fallback stop.
      const lp = liquidityPick(await chainFor(l.underlying, expiry, sig.side), sig.side, sig.price, cap, hist.filter((b) => b.t + 300_000 <= now), p.timeStopMin - minutes, p, await oiFor(l.underlying, expiry, sig.side), sig.side === "call" ? sig.rangeLow : sig.rangeHigh);
      const pick = lp.pick;
      // Projection: chance the underlying reaches the target level by the time stop.
      const proj = pick ? projectTakeProfit({ type: sig.side, strike: pick.strike, spot: sig.price, price: pick.mid || pick.ask, entry: pick.ask, nowMin: minutes, timeStopMin: p.timeStopMin, tpPct: p.tpPct, slPct: p.slPct, minutesAfterClose: minutesAfterClose(day, expiry) }) : null;
      const features = {
        horizon: p.horizon,
        expiry,
        signalMin: sig.closeMin,
        rvol: sig.flow.rvol,
        closePos: sig.flow.closePos,
        flow: sig.flow.reason,
        rangeHigh: sig.rangeHigh,
        rangeLow: sig.rangeLow,
        rangePct: ((sig.rangeHigh - sig.rangeLow) / sig.price) * 100,
        spot: sig.price,
        ...(lp.plan ? { uStop: lp.plan.stop, uTarget: lp.plan.target, targetProb: Math.round(lp.plan.prob * 100) / 100, optionTpProb: lp.plan.probOption, evPct: lp.plan.evPct, math: lp.plan.math, target: lp.plan.reason } : {}),
        ...(pick ? { strike: pick.strike, distancePct: ((pick.strike - sig.price) / sig.price) * 100, bid: pick.bid, ask: pick.ask, spreadPct: pick.mid > 0 ? ((pick.ask - pick.bid) / pick.mid) * 100 : null, iv: pick.iv, delta: pick.delta, theta: pick.theta } : {}),
        minutesLeft: 16 * 60 - minutes,
        ...(proj ? { reachProb: Math.round(proj.reachProb * 100) / 100, spotForTarget: proj.spotForTargetAtStop, flatAtTimeStop: proj.flatAtTimeStop } : {}),
      };
      const prem = premiumFor(pick, sig.side, sig.price, hist, minutes, day, expiry);
      const wOrb = await wallsFor(l.underlying, expiry, sig.side, sig.price, lp.plan?.target ?? null);
      Object.assign(features, prem.features, wOrb.features);
      const cg = costGate(pick, lp.plan?.probOption, p, calib.get(p.horizon));
      const gOrb = await guideChecks({ underlying: l.underlying, horizon: p.horizon, holdDays: 0, side: sig.side, pick, chain: await chainFor(l.underlying, expiry, sig.side), spot: sig.price, target: lp.plan?.target ?? null, rv: (prem.features as { realizedVol?: number | null }).realizedVol ?? null, years: yearsTo(minutes, day, expiry), day, expiry });
      Object.assign(features, cg.features, gOrb.features);
      const skip = lp.skip ?? (prem.check && !prem.check.ok ? `skipped: ${prem.check.reason}` : undefined) ?? (!wOrb.read.ok ? `skipped: ${wOrb.read.reason}` : undefined) ?? (!cg.ok ? `skipped: ${cg.reason}` : undefined) ?? gOrb.skip ?? (pick && proj && p.minReachPct && proj.reachProb * 100 < p.minReachPct ? `skipped: ${Math.round(proj.reachProb * 100)}% chance to reach the target by the time stop (lane needs ${p.minReachPct}%)` : undefined);
      await recordEntry(l, p, day, sig.side, pick, features, `${l.underlying} closed ${sig.side === "call" ? "above" : "below"} its ${p.orbMinutes}m range (${sig.rangeLow.toFixed(2)}–${sig.rangeHigh.toFixed(2)}). ${sig.flow.reason}.${lp.plan ? ` ${lp.plan.reason}.` : ""}`, skip);
    }
    logFunnel(now, all.length);
  } catch (err) {
    status.lastError = err instanceof Error ? err.message : String(err);
    countSkip(`error: ${status.lastError.slice(0, 60)}`);
    logger.warn(`[options-lab] entries: ${status.lastError}`);
  } finally {
    entryBusy = false;
  }
}

/**
 * The options guide's checks for an intraday buy (optionsMath.ts): the option's IV
 * against the stock's realized volatility (don't pay the seller's premium when it's
 * rich), and the ticket to write down before entering: paid, breakeven, max loss,
 * exact odds in the money (N(d2)) and of a profit at expiry.
 */
async function wallsFor(underlying: string, expiry: string, side: "call" | "put", spot: number, target: number | null) {
  const [callOi, putOi] = await Promise.all([oiFor(underlying, expiry, "call"), oiFor(underlying, expiry, "put")]);
  const w = wallConfluence(side, spot, target, callOi, putOi);
  return { read: w, features: { walls: { call: w.callWall, put: w.putWall, tag: w.tag, note: w.reason } } };
}

/** Years from now (NY minutes) to an expiry's close, in trading time (at least 5 minutes). */
function yearsTo(minutes: number, day: string, expiry: string): number {
  return Math.max(5, 16 * 60 - minutes + minutesAfterClose(day, expiry)) / (252 * 390);
}

function premiumFor(pick: { strike: number; ask: number; iv?: number | null } | null | undefined, side: "call" | "put", spot: number, hist: Bar5[], minutes: number, day: string, expiry: string) {
  if (!pick) return { check: null, features: {} };
  const s5 = vol5m(hist);
  const rv = s5 ? s5 * Math.sqrt(PROB.stepsPerYear) : null;
  const years = Math.max(5, 16 * 60 - minutes + minutesAfterClose(day, expiry)) / (252 * 390);
  const check = buyerPremiumCheck(pick.iv, rv);
  const ticket = entryTicket({ type: side, spot, strike: pick.strike, premium: pick.ask, iv: pick.iv ?? null, years });
  return { check, features: { ticket, realizedVol: rv, vrp: check.vrp, premiumCheck: check.reason } };
}

/**
 * A GenesisFX lane's entry on the 5m candle that just closed: the playbook's
 * idea on the underlying, then the lane's proven confluences (same gate as
 * GenesisFX), then the Greeks, then the contract. Skips are recorded with why.
 */
async function genesisEntry(
  l: OptionLane,
  p: LaneParams,
  day: string,
  now: number,
  minutes: number,
  earliestCloseMin: number,
  chainFor: (u: string, expiry: string, side: "call" | "put") => Promise<alpaca.ChainQuote[]>,
): Promise<void> {
  if (!isGenesisSignal(p.signal)) return;
  const hist = (await historyBars(l.underlying, now).catch(() => [] as Bar5[])).filter((b) => b.t + 300_000 <= now);
  const last = hist[hist.length - 1];
  if (!last || nyDate(last.t) !== day) {
    countSkip(hist.length ? "playbook: no candle from today yet (data source)" : "playbook: no price bars (data source)");
    return;
  }
  const closeT = last.t + 300_000;
  // Fresh only: the candle closed in the last 2 minutes (entries run every minute).
  if (now - closeT > 2 * 60_000 || nyMinutes(last.t) + 5 < earliestCloseMin) {
    countSkip("playbook: waiting for the next 5m candle");
    return;
  }
  const idea = genesisIdea(p.signal, hist, l.underlying, closeT);
  if (!idea) {
    countSkip("playbook: no setup on this candle");
    return;
  }
  const side: "call" | "put" = idea.side === "buy" ? "call" : "put";
  // The entry candle's tape (volume, order flow, close) feeds the probability model.
  const flow = flowConfirms(hist, last, side);
  const ideaLv = underlyingLevels(idea, 2);
  const tags = entryTags(hist, p.signal, idea, closeT);
  const laneConf = (l.backtest as { confluence?: Parameters<typeof confluenceGate>[0] } | null)?.confluence;
  const cg = confluenceGate(laneConf, tags);
  // The setup-edge equation on the underlying (setupScore.ts), weighted by what this lane's backtest proved.
  const btStats = (l.backtest as { stats?: { winRate?: number } } | null)?.stats;
  const edge = entryEdge(hist, p.signal, idea, closeT, {
    baseWinRate: btStats?.winRate ?? null,
    rr: Math.abs(ideaLv.target - idea.referencePrice) / Math.max(1e-9, Math.abs(idea.referencePrice - ideaLv.stop)),
    weights: learnedWeights(laneConf),
  });
  const eg = edgeEngage(edge, OPTIONS_EDGE_GATE);
  const expiry = p.horizon === "0dte" ? day : nextExpiry(l.underlying, day);
  const cap = p.horizon === "0dte" ? Math.min(p.priceCap, MAX_ENTRY_PRICE) : p.priceCap;
  // The playbook's stop stays; the target and strike come from the next liquidity pool.
  const lp = liquidityPick(await chainFor(l.underlying, expiry, side), side, idea.referencePrice, cap, hist, p.timeStopMin - minutes, p, await oiFor(l.underlying, expiry, side), ideaLv.stop);
  const pick = lp.pick;
  const lv = lp.plan ? { stop: ideaLv.stop, target: lp.plan.target } : ideaLv;
  // Theta paid to the time stop, in days (intraday share of a 390-minute session).
  const thetaDays = Math.max(0, p.timeStopMin - minutes) / 390;
  const greeks = pick ? greeksConfluence(pick, Math.abs(lv.target - idea.referencePrice), thetaDays) : null;
  const proj = pick ? projectTakeProfit({ type: side, strike: pick.strike, spot: idea.referencePrice, price: pick.mid || pick.ask, entry: pick.ask, nowMin: minutes, timeStopMin: p.timeStopMin, tpPct: p.tpPct, slPct: p.slPct, minutesAfterClose: minutesAfterClose(day, expiry) }) : null;
  const prem = premiumFor(pick, side, idea.referencePrice, hist, minutes, day, expiry);
  const wPb = await wallsFor(l.underlying, expiry, side, idea.referencePrice, lv.target);
  const costs = costGate(pick, lp.plan?.probOption, p, calib.get(p.horizon));
  const gPb = await guideChecks({ underlying: l.underlying, horizon: p.horizon, holdDays: 0, side, pick, chain: await chainFor(l.underlying, expiry, side), spot: idea.referencePrice, target: lv.target, rv: (prem.features as { realizedVol?: number | null }).realizedVol ?? null, years: yearsTo(minutes, day, expiry), day, expiry });
  const skip =
    !cg.ok ? `skipped: ${cg.reason}`
    : !eg.ok ? `skipped: ${eg.reason}`
    : lp.skip ? lp.skip
    : prem.check && !prem.check.ok ? `skipped: ${prem.check.reason}`
    : !wPb.read.ok ? `skipped: ${wPb.read.reason}`
    : greeks && !greeks.ok ? `skipped: ${greeks.reason}`
    : !costs.ok ? `skipped: ${costs.reason}`
    : gPb.skip ? gPb.skip
    : pick && proj && p.minReachPct && proj.reachProb * 100 < p.minReachPct ? `skipped: ${Math.round(proj.reachProb * 100)}% chance to reach the target by the time stop (lane needs ${p.minReachPct}%)`
    : undefined;
  const features = {
    horizon: p.horizon,
    expiry,
    signal: p.signal,
    edge: { e: Number(edge.e.toFixed(3)), p: Number(edge.p.toFixed(3)), ev: Number(edge.ev.toFixed(3)), parts: edge.parts },
    signalMin: nyMinutes(last.t) + 5,
    rvol: flow.rvol,
    closePos: flow.closePos,
    flow: flow.reason,
    spot: idea.referencePrice,
    why: idea.reason,
    uStop: lv.stop,
    uTarget: lv.target,
    ...(lp.plan ? { targetProb: Math.round(lp.plan.prob * 100) / 100, optionTpProb: lp.plan.probOption, evPct: lp.plan.evPct, math: lp.plan.math, target: lp.plan.reason } : {}),
    tags,
    confluence: cg.ok ? cg.note : cg.reason,
    ...(greeks ? { greeks: greeks.tags, greeksNote: greeks.reason, payoff: greeks.payoff } : {}),
    ...(pick ? { strike: pick.strike, distancePct: ((pick.strike - idea.referencePrice) / idea.referencePrice) * 100, bid: pick.bid, ask: pick.ask, spreadPct: pick.mid > 0 ? ((pick.ask - pick.bid) / pick.mid) * 100 : null, iv: pick.iv, delta: pick.delta, theta: pick.theta } : {}),
    minutesLeft: 16 * 60 - minutes,
    ...(proj ? { reachProb: Math.round(proj.reachProb * 100) / 100 } : {}),
    ...prem.features,
    ...wPb.features,
    ...costs.features,
    ...gPb.features,
  };
  await recordEntry(l, p, day, side, pick, features, `${signalLabel(p.signal)} on ${l.underlying}: ${idea.reason}. ${flow.reason}. Underlying stop ${lv.stop.toFixed(2)}, target ${lv.target.toFixed(2)}. ${greeks?.reason ?? ""} ${cg.ok ? `(${cg.note})` : ""}`.trim(), skip);
}

/** Every 10 seconds in market hours: fills, targets, stops, time stops, end-of-day flatten (0DTE and day trades). */
export async function paperExits(now = Date.now()): Promise<void> {
  if (exitBusy || !alpaca.alpacaConfigured()) return;
  const clock = nyClock(new Date(now));
  // Quotes outside the session are stale: positions held overnight (swings) wait for the open.
  if (clock.weekday < 1 || clock.weekday > 5 || clock.minutes < 9 * 60 + 30 || clock.minutes >= 16 * 60) return;
  exitBusy = true;
  try {
    const open = (await db.select().from(optionPaperTradesTable).where(eq(optionPaperTradesTable.status, "open"))) as OptionPaperTrade[];
    if (!open.length) return;
    const lanes = new Map(((await db.select().from(optionLanesTable).where(inArray(optionLanesTable.id, open.map((t) => t.laneId)))) as OptionLane[]).map((l) => [l.id, l]));
    const minutes = nyMinutes(now);
    // 1. Entry fills.
    for (const t of open.filter((x) => x.entryPrice === null && x.entryOrderId && !isModelContract(x.contract))) {
      const o = await alpaca.getOrder(t.entryOrderId!);
      if (o.filledAvgPrice !== null && o.filledQty > 0) {
        await db.update(optionPaperTradesTable).set({ entryPrice: o.filledAvgPrice, qty: o.filledQty }).where(eq(optionPaperTradesTable.id, t.id));
        t.entryPrice = o.filledAvgPrice;
        t.qty = o.filledQty;
      } else if (now - t.openedAt.getTime() > LAB.entryFillTimeoutMs || ["canceled", "expired", "rejected"].includes(o.status)) {
        await alpaca.cancelOrder(t.entryOrderId!);
        await db.update(optionPaperTradesTable).set({ status: "failed", exitReason: `entry not filled (${o.status})`, closedAt: new Date() }).where(eq(optionPaperTradesTable.id, t.id));
        t.status = "failed";
      }
    }
    // 2. Exit fills for trades already sent out.
    for (const t of open.filter((x) => x.exitOrderId && x.status === "open" && !isModelContract(x.contract))) {
      const o = await alpaca.getOrder(t.exitOrderId!);
      if (o.filledAvgPrice !== null && o.filledQty > 0) {
        const pnl = (o.filledAvgPrice - (t.entryPrice ?? 0)) * 100 * t.qty;
        await db.update(optionPaperTradesTable).set({ status: "closed", exitPrice: o.filledAvgPrice, pnlUsd: Math.round(pnl * 100) / 100, closedAt: new Date() }).where(eq(optionPaperTradesTable.id, t.id));
        notifyAdmins({ level: pnl >= 0 ? "info" : "warning", title: `Paper ${HORIZON_LABEL[(lanes.has(t.laneId) ? paramsOf(lanes.get(t.laneId)!) : clampParams({})).horizon]} ${pnl >= 0 ? "win" : "loss"}: ${t.contract} ${pnl >= 0 ? "+" : "−"}$${Math.abs(pnl).toFixed(0)}`, body: `${t.exitReason}: in $${(t.entryPrice ?? 0).toFixed(2)}, out $${o.filledAvgPrice.toFixed(2)}.`, email: process.env.ALPACA_LAB_EMAIL_EACH === "true", dedupeKey: `lab-exit:${t.id}`, nySessionOnly: true });
      }
    }
    // 3. Decide exits for filled, not-yet-exiting trades.
    const live = open.filter((x) => x.status === "open" && x.entryPrice !== null && !x.exitOrderId);
    if (!live.length) return;
    const realSyms = [...new Set(live.filter((t) => !isModelContract(t.contract)).map((t) => t.contract))];
    const quotes: Record<string, { bid: number; ask: number; at?: number }> = realSyms.length ? await alpaca.latestQuotes(realSyms) : {};
    for (const t of live.filter((x) => isModelContract(x.contract))) {
      const mq = await spxModelQuote(t.contract, now).catch(() => null);
      if (mq) quotes[t.contract] = mq;
    }
    for (const t of live) {
      const l = lanes.get(t.laneId);
      const p = l ? paramsOf(l) : clampParams({});
      const q = quotes[t.contract];
      const bid = q?.bid ?? 0;
      const entry = t.entryPrice!;
      // Trail profits exactly like GenesisFX (trailing.ts): R = entry × stop %.
      const risk = entry * (p.slPct / 100);
      const best = Math.max(t.bestPrice ?? entry, bid);
      let stop = t.trailStop ?? entry - risk;
      const next = bid > 0 ? optionTrailStop(entry, risk, best, stop, entry * (p.tpPct / 100)) : null;
      if (next !== null) stop = next;
      if (best !== t.bestPrice || stop !== t.trailStop) {
        await db.update(optionPaperTradesTable).set({ bestPrice: best, trailStop: stop }).where(eq(optionPaperTradesTable.id, t.id));
      }
      const trailed = stop > entry - risk + 1e-9;
      const today = nyDate(now);
      const expiry = alpaca.parseOcc(t.contract)?.expiry ?? today;
      const swingOut =
        p.horizon !== "swing" ? null
        : calendarDaysBetween(today, expiry) <= SWING.exitDte && minutes >= p.timeStopMin ? `${SWING.exitDte} days to expiry`
        : tradingDaysBetween(t.day, today) >= p.holdDays && minutes >= p.timeStopMin ? `held ${p.holdDays} trading days`
        : null;
      // GenesisFX lanes: the playbook's own stop and target on the underlying close the option too.
      const f = (t.features ?? {}) as { uStop?: number; uTarget?: number };
      const uOut =
        typeof f.uStop === "number" && typeof f.uTarget === "number"
          ? underlyingExit(t.side as "call" | "put", (await liveBars(t.underlying, now).catch(() => [] as Bar5[])).at(-1)?.c ?? 0, { stop: f.uStop, target: f.uTarget })
          : null;
      const why =
        p.horizon !== "swing" && minutes >= LAB.flattenMin ? `end-of-day flatten (${HORIZON_LABEL[p.horizon]})`
        : p.horizon !== "swing" && minutes >= p.timeStopMin ? "time stop"
        : uOut ? uOut
        : swingOut ? swingOut
        : bid > 0 && bid >= entry * (1 + p.tpPct / 100) ? `target +${p.tpPct}%`
        : bid > 0 && bid <= stop ? (trailed ? `trailing stop (locked ${stop >= entry ? "+" : ""}${(((stop - entry) / entry) * 100).toFixed(0)}%)` : `stop −${p.slPct}%`)
        : null;
      if (!why) continue;
      if (isModelContract(t.contract)) {
        // Simulated exit at the modeled bid.
        const exitPx = Math.max(0, bid);
        const pnl = (exitPx - entry) * 100 * t.qty;
        await db.update(optionPaperTradesTable).set({ status: "closed", exitOrderId: "model", exitReason: why, exitPrice: exitPx, pnlUsd: Math.round(pnl * 100) / 100, closedAt: new Date() }).where(eq(optionPaperTradesTable.id, t.id));
        continue;
      }
      const o = await alpaca.placeOrder({ symbol: t.contract, qty: t.qty, side: "sell", clientId: `lab-x-${t.id}` });
      await db.update(optionPaperTradesTable).set({ exitOrderId: o.id, exitReason: why }).where(eq(optionPaperTradesTable.id, t.id));
    }
  } catch (err) {
    status.lastError = err instanceof Error ? err.message : String(err);
    logger.warn(`[options-lab] exits: ${status.lastError}`);
  } finally {
    exitBusy = false;
  }
}

/**
 * "Estimate profits" for a lane: the contract it would buy right now (today's
 * signal side if it has one, else the side the day is leaning), with the
 * take-profit projection to its time stop. Outside the session it's as of the open.
 */
export async function estimateLane(laneId: string, now = Date.now()): Promise<{
  lane: string; horizon: Horizon; side: "call" | "put"; basis: string; contract: string; strike: number; expiry: string; entry: number; spot: number; projection: Projection; nowMin: number; timeStopMin: number; tpPct: number; slPct: number;
} | null> {
  const [l] = (await db.select().from(optionLanesTable).where(eq(optionLanesTable.id, laneId))) as OptionLane[];
  if (!l) return null;
  const p = paramsOf(l);
  const u = l.underlying;
  const day = nyDate(now);
  const bars = (await liveBars(u, now).catch(() => [] as Bar5[])).filter((b) => b.t + 300_000 <= now);
  const sig = bars.length ? orbSignal(bars, p.cutoffMin, p.orbMinutes, OPTIONS_FIRST_ENTRY_MIN) : null;
  const daily = !bars.length ? await dailyBars(u, new Date(now).toISOString()).catch(() => [] as Bar5[]) : [];
  const spot = bars[bars.length - 1]?.c ?? daily[daily.length - 1]?.c ?? 0;
  if (!(spot > 0)) throw new Error(`No live ${u} price right now`);
  const side: "call" | "put" = sig?.side ?? (bars.length ? (bars[bars.length - 1]!.c >= bars[0]!.o ? "call" : "put") : "call");
  const basis = sig ? `today's ${p.orbMinutes}m range breakout (${sig.side})` : bars.length ? `no signal yet today: priced as a ${side} (the day is leaning ${side === "call" ? "up" : "down"})` : "market closed: priced as a call at the last close";
  const expiry = p.horizon === "swing" ? swingExpiry(day) : p.horizon === "day" ? nextExpiry(u, day) : isExpiryDay(u, day) ? day : nextExpiry(u, day);
  const cap = p.horizon === "0dte" ? Math.min(p.priceCap, MAX_ENTRY_PRICE) : p.priceCap;
  const ch = isSpx(u) ? await spxModelChain(side, now) : await alpaca.chain(u, expiry, side).catch(() => [] as alpaca.ChainQuote[]);
  const pick = nearest(ch, side, spot, cap, p.horizon === "swing" ? spot * 0.005 : 0.5, p.horizon === "swing" ? MAX_OTM_PCT.swing : MAX_OTM_PCT.intraday);
  if (!pick) throw new Error(`No ${u} ${side} at or under $${cap.toFixed(2)} for ${expiry}`);
  const minutes = nyMinutes(now);
  const nowMin = Math.min(Math.max(minutes, 9 * 60 + 45), p.timeStopMin - 5);
  const timeStopMin = p.timeStopMin + (p.horizon === "swing" ? p.holdDays * 390 : 0);
  const projection = projectTakeProfit({ type: side, strike: pick.strike, spot, price: pick.mid || pick.ask, entry: pick.ask, nowMin, timeStopMin, tpPct: p.tpPct, slPct: p.slPct, minutesAfterClose: minutesAfterClose(day, expiry) });
  return { lane: describeLane(u, p), horizon: p.horizon, side, basis, contract: pick.symbol, strike: pick.strike, expiry, entry: pick.ask, spot, projection, nowMin, timeStopMin, tpPct: p.tpPct, slPct: p.slPct };
}

/** Projection widget data for an open paper trade (or the latest one). */
export async function projectionFor(tradeId: string): Promise<{ trade: OptionPaperTrade; projection: Projection; spot: number; bid: number | null; nowMin: number; horizon: Horizon; expiry: string } | null> {
  const [t] = (await db.select().from(optionPaperTradesTable).where(eq(optionPaperTradesTable.id, tradeId))) as OptionPaperTrade[];
  if (!t || t.contract === "-" || t.entryPrice === null) return null;
  const [l] = (await db.select().from(optionLanesTable).where(eq(optionLanesTable.id, t.laneId))) as OptionLane[];
  const p = l ? paramsOf(l) : clampParams({});
  const occ = alpaca.parseOcc(t.contract);
  if (!occ) return null;
  const now = Date.now();
  const bars = await liveBars(t.underlying, now);
  const spot = bars[bars.length - 1]?.c ?? Number((t.features as { spot?: number } | null)?.spot ?? 0);
  const q = isModelContract(t.contract) ? await spxModelQuote(t.contract, now).catch(() => null) : (await alpaca.latestQuotes([t.contract]).catch(() => ({}) as Record<string, { bid: number; ask: number }>))[t.contract];
  const mid = q && q.bid > 0 && q.ask > 0 ? (q.bid + q.ask) / 2 : t.entryPrice;
  const today = nyDate(now);
  const after = minutesAfterClose(today, occ.expiry);
  const nowMin = Math.min(Math.max(nyMinutes(now), 9 * 60 + 30), p.timeStopMin - 5);
  // Swing: project to the last holding day's time stop (trading minutes past today's close).
  const daysLeft = p.horizon === "swing" ? Math.max(0, p.holdDays - tradingDaysBetween(t.day, today)) : 0;
  const timeStopMin = p.timeStopMin + daysLeft * 390;
  const projection = projectTakeProfit({ type: occ.type, strike: occ.strike, spot, price: mid, entry: t.entryPrice, nowMin: p.horizon === "swing" ? Math.min(Math.max(nyMinutes(now), 9 * 60 + 30), 16 * 60) : nowMin, timeStopMin, tpPct: p.tpPct, slPct: p.slPct, stop: t.trailStop, minutesAfterClose: after });
  return { trade: t, projection, spot, bid: q?.bid ?? null, nowMin, horizon: p.horizon, expiry: occ.expiry };
}

/**
 * "Estimate profits" for an open options trade: the probability model
 * (targetProb.ts) projected from now to the time stop: P(take-profit),
 * P(stop), the contract's expected value if held and the expected P&L at each
 * checkpoint. Live Greeks from the chain; for a contract without them (the
 * modeled SPX chain) delta/gamma are estimated with Black–Scholes from the
 * stock's realized volatility and marked as estimated.
 */
export async function estimateFor(tradeId: string) {
  const [t] = (await db.select().from(optionPaperTradesTable).where(eq(optionPaperTradesTable.id, tradeId))) as OptionPaperTrade[];
  if (!t || t.contract === "-" || t.entryPrice === null) return null;
  const [l] = (await db.select().from(optionLanesTable).where(eq(optionLanesTable.id, t.laneId))) as OptionLane[];
  const p = l ? paramsOf(l) : clampParams({});
  const occ = alpaca.parseOcc(t.contract);
  if (!occ) return null;
  const now = Date.now();
  const hist = await historyBars(t.underlying, now).catch(() => [] as Bar5[]);
  const live = await liveBars(t.underlying, now).catch(() => [] as Bar5[]);
  const spot = live[live.length - 1]?.c ?? hist[hist.length - 1]?.c ?? Number((t.features as { spot?: number } | null)?.spot ?? 0);
  if (!(spot > 0)) throw new Error(`No ${t.underlying} price right now`);
  // Quote + Greeks for this exact contract.
  const row = isModelContract(t.contract) ? null : (await alpaca.chain(t.underlying, occ.expiry, occ.type).catch(() => [] as alpaca.ChainQuote[])).find((c) => c.symbol === t.contract) ?? null;
  const q = row ?? (isModelContract(t.contract) ? await spxModelQuote(t.contract, now).catch(() => null) : null);
  const mid = q && q.bid > 0 && q.ask > 0 ? (q.bid + q.ask) / 2 : t.entryPrice;
  const sigma5m = vol5m(hist) ?? 0.0015;
  const today = nyDate(now);
  const nowMin = Math.min(Math.max(nyMinutes(now), 9 * 60 + 30), 16 * 60);
  const daysLeft = p.horizon === "swing" ? Math.max(0, p.holdDays - tradingDaysBetween(t.day, today)) : 0;
  const minutesLeft = Math.max(5, p.timeStopMin + daysLeft * 390 - nowMin);
  let delta = row?.delta ?? null;
  let gamma = row?.gamma ?? null;
  const theta = row?.theta ?? null;
  const iv = row?.iv ?? null;
  let estimated = false;
  if (delta === null) {
    // Black–Scholes delta/gamma from realized volatility, to the expiry's close.
    const sigmaYr = sigma5m * Math.sqrt(PROB.stepsPerYear);
    const yrs = Math.max(1, 16 * 60 - nowMin + minutesAfterClose(today, occ.expiry)) / (252 * 390);
    const d1 = (Math.log(spot / occ.strike) + 0.5 * sigmaYr * sigmaYr * yrs) / (sigmaYr * Math.sqrt(yrs));
    delta = occ.type === "call" ? normCdf(d1) : normCdf(d1) - 1;
    gamma = Math.exp(-0.5 * d1 * d1) / Math.sqrt(2 * Math.PI) / (spot * sigmaYr * Math.sqrt(yrs));
    estimated = true;
  }
  const last = hist[hist.length - 1] ?? live[live.length - 1];
  const evidence = last ? tapeEvidence(hist.length ? hist : live, last) : { flow: null, close: 0, rvol: null };
  const tpPrice = t.entryPrice * (1 + p.tpPct / 100);
  const stopPrice = t.trailStop ?? t.entryPrice * (1 - p.slPct / 100);
  const proj = projectOverTime({ side: occ.type, spot, now: mid, entry: t.entryPrice, tpPrice, stopPrice, qty: t.qty, delta, gamma, theta, iv, sigma5m, evidence, minutesLeft, points: 8 });
  const f = (t.features ?? {}) as { uTarget?: number; uStop?: number };
  const target = typeof f.uTarget === "number" ? targetProbability({ spot, target: f.uTarget, side: occ.type, sigma5m, minutesLeft, evidence }) : null;
  const hhmm = (m: number) => `${Math.floor(m / 60) % 24}:${String(m % 60).padStart(2, "0")}`;
  const end = proj.points[proj.points.length - 1]!;
  return {
    tradeId: t.id,
    contract: t.contract,
    underlying: t.underlying,
    type: occ.type,
    strike: occ.strike,
    expiry: occ.expiry,
    horizon: p.horizon,
    qty: t.qty,
    spot,
    entry: t.entryPrice,
    now: mid,
    tpPrice,
    stopPrice,
    trailing: t.trailStop !== null,
    greeks: { delta, gamma, theta, iv, estimated },
    evidence,
    sigma5m,
    mu: proj.mu,
    minutesLeft,
    points: proj.points.map((pt) => ({ ...pt, clock: p.horizon === "swing" ? `+${Math.round(pt.min / 60)}h` : `${hhmm(nowMin + pt.min)} ET` })),
    summary: {
      pTp: end.pTp,
      pStop: end.pStop,
      expPnlUsd: end.expPnlUsd,
      pnlNowUsd: (mid - t.entryPrice) * 100 * t.qty,
      ...(target ? { underlyingTarget: f.uTarget, pTarget: target.pTarget } : {}),
    },
    explain: `${target ? `${target.explain}. ` : ""}By the time stop: ${Math.round(end.pTp * 100)}% take-profit at $${tpPrice.toFixed(2)}, ${Math.round(end.pStop * 100)}% stop at $${stopPrice.toFixed(2)}, expected P&L ${end.expPnlUsd >= 0 ? "+" : "−"}$${Math.abs(end.expPnlUsd).toFixed(0)}${estimated ? " (Greeks estimated)" : ""}.`,
  };
}

// ── Schedule ────────────────────────────────────────────────────────────────

let started = false;
let learnedDay = "";

let regradedSlot = "";
let ivSnapDay = "";

export function startOptionsLab(): void {
  if (started) return;
  started = true;
  if (!alpaca.alpacaConfigured()) {
    logger.info("[options-lab] off: add ALPACA_API_KEY_ID and ALPACA_API_SECRET_KEY (paper) in Railway");
  } else {
    // First run: seed the lanes and backtest them now, so passing lanes can
    // paper trade from the next session instead of waiting for tonight.
    setTimeout(async () => {
      await loadBotWatchlist().catch((e) => logger.warn(`[options-lab] watchlist: ${e instanceof Error ? e.message : String(e)}`));
      // Key check: trading host and data host, so a bad key says which side refuses it.
      const trade = await alpaca.account().then(() => "accepted").catch((e) => (e instanceof alpaca.AlpacaError ? `refused (${e.status})` : "unreachable"));
      const data = await alpaca.stockBars("SPY", new Date(Date.now() - 5 * 86_400_000).toISOString(), new Date().toISOString(), "1Day").then(() => "accepted").catch((e) => (e instanceof alpaca.AlpacaError ? `refused (${e.status})` : "unreachable"));
      status.keyCheck = `paper trading ${trade}, market data ${data}; ${alpaca.keyShape()}`;
      logger.info(`[options-lab] keys: ${status.keyCheck}`);
      if (trade !== "accepted" || data !== "accepted") {
        notifyAdmins({ level: "warning", title: "Options lab: Alpaca keys not working", body: `${status.keyCheck}. Both values must come from the same Regenerate on the PAPER dashboard.`, dedupeKey: "alpaca-keys", nySessionOnly: true });
        return;
      }
      const any = await db.select({ id: optionLanesTable.id }).from(optionLanesTable).where(ne(optionLanesTable.stage, "retired")).limit(1).catch(() => [{ id: "?" }]);
      if (!any.length) void runLearn().catch(() => undefined);
      else void ensureSeeded().then(() => backtestLanes()).catch(() => undefined); // new watchlist tickers
    }, 90_000).unref?.();
  }
  // Entries 5 s after each minute (candles close on the minute).
  setTimeout(() => {
    void paperEntries();
    setInterval(() => void paperEntries(), 60_000).unref?.();
  }, 60_000 - (Date.now() % 60_000) + 5_000).unref?.();
  setInterval(() => void paperExits(), 10_000).unref?.();
  // IV history for IV rank: one ATM reading per ticker per day, near the close (15:40 ET).
  setInterval(() => {
    const now = Date.now();
    const { minutes, weekday } = nyClock(new Date(now));
    const day = nyDate(now);
    if (!alpaca.alpacaConfigured() || ivSnapDay === day || weekday < 1 || weekday > 5 || minutes < 15 * 60 + 40 || minutes >= 16 * 60) return;
    ivSnapDay = day;
    void (async () => {
      const lanes = (await db.select({ u: optionLanesTable.underlying }).from(optionLanesTable)) as Array<{ u: string }>;
      const r = await snapshotIv([...new Set([...watchlist(), ...lanes.map((x) => x.u)])], now);
      logger.info(`[options-lab] IV snapshot ${day}: ${r.saved} tickers saved`);
    })().catch((e) => logger.warn(`[options-lab] IV snapshot: ${e instanceof Error ? e.message : String(e)}`));
  }, 60_000).unref?.();
  // Re-grade on paper results every two hours in the session (10:00–16:00 ET), like the Futures lanes.
  setInterval(() => {
    const now = new Date();
    const { minutes, weekday } = nyClock(now);
    if (!alpaca.alpacaConfigured() || status.running || weekday < 1 || weekday > 5 || minutes < 10 * 60 || minutes > 16 * 60) return;
    const slot = `${nyDate(now.getTime())}:${Math.floor(minutes / 120)}`;
    if (regradedSlot === slot) return;
    regradedSlot = slot;
    void regrade().catch((e) => logger.warn(`[options-lab] regrade: ${e instanceof Error ? e.message : String(e)}`));
  }, 60_000).unref?.();
  setInterval(() => {
    const now = new Date();
    const { minutes, weekday } = nyClock(now);
    const day = nyDate(now.getTime());
    if (!alpaca.alpacaConfigured() || status.running || learnedDay === day || weekday < 1 || weekday > 5 || minutes < 16 * 60 + 30) return;
    learnedDay = day;
    void runLearn().catch(() => undefined); // logged inside; never let it crash the server
  }, 60_000).unref?.();
}

export async function runLearn(): Promise<{ promoted: number; retired: number; born: number }> {
  if (status.running) throw new Error("The lab is already running");
  status.running = true;
  try {
    const r = await learn();
    const lanes = (await db.select().from(optionLanesTable)) as OptionLane[];
    const day = nyDate(Date.now());
    const todays = (await db.select().from(optionPaperTradesTable).where(and(eq(optionPaperTradesTable.day, day), eq(optionPaperTradesTable.status, "closed")))) as OptionPaperTrade[];
    const pnl = todays.reduce((a, t) => a + (t.pnlUsd ?? 0), 0);
    // Kept up with: a weekday where paper lanes were ready but the lab made no tries at all gets flagged.
    const tries = (await db.select({ id: optionPaperTradesTable.id }).from(optionPaperTradesTable).where(eq(optionPaperTradesTable.day, day))) as Array<{ id: string }>;
    const ready = lanes.filter((l) => (l.stage === "paper" || l.stage === "proven") && onWatchlist(l.underlying));
    // The day's notes go out once a day (restarts re-run this), in the app only: no email.
    if (ready.length && tries.length === 0 && (await claimOnce(`lab-idle:${day}`, 36 * 3_600_000))) {
      notifyAdmins({
        level: "warning",
        title: "Options lab took no trades today",
        body:
          `${ready.length} lanes were ready on paper but none tried an entry (${status.scansToday} entry scans today). ` +
          (status.scansToday === 0
            ? "The lab never scanned: check the Alpaca paper keys and that the server ran during market hours."
            : "No lane got a fresh signal before its cutoff, or every 0DTE lane's ticker had no expiry today. If this repeats, check the bot watchlist and the lanes' cutoffs."),
        dedupeKey: `lab-idle:${day}`,
      });
    }
    if (await claimOnce(`lab-day:${day}`, 36 * 3_600_000)) notifyAdmins({
      level: "info",
      title: `Options lab day: ${todays.length} paper trades, ${pnl >= 0 ? "+" : "−"}$${Math.abs(pnl).toFixed(0)}`,
      body: `${lanes.filter((l) => l.stage === "proven").length} proven, ${lanes.filter((l) => l.stage === "paper").length} paper, ${lanes.filter((l) => l.stage === "study").length} in study. Tonight: ${r.promoted} promoted, ${r.retired} retired, ${r.born} new variants.`,
      dedupeKey: `lab-day:${day}`,
    });
    status.lastError = null;
    return r;
  } catch (err) {
    status.lastError = err instanceof Error ? err.message : String(err);
    logger.warn(`[options-lab] learn: ${status.lastError}`);
    throw err;
  } finally {
    status.running = false;
  }
}
