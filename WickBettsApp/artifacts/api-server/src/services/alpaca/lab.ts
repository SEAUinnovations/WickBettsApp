// The options lab: runs the 0DTE lanes (lanes.ts) end to end on Alpaca paper.
//
//   Backtest  (nightly, and for new lanes)  replays the last ~40 sessions on
//             real SPY/QQQ 0DTE option bars from Alpaca.
//   Paper     (live, 09:30–16:00 ET)  each paper/proven lane takes its own ORB
//             signal once a day: 1 contract, limit at the ask, its own target,
//             stop and time stop, checked every 10 seconds; everything open is
//             closed by 15:55 (0DTE).
//   Learn     (16:30 ET)  re-scores every lane on its real paper trades
//             (consistency first), promotes / demotes / retires, breeds
//             variants of the best, and backtests the new ones.
// Paper trades are recorded with the features at entry so later analysis can
// find what separates the winners. The best proven lane drives the live 0DTE
// desk's rules (zeroDteDesk.ts).

import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, ne } from "drizzle-orm";
import { db, optionLanesTable, optionPaperTradesTable, type OptionLane, type OptionPaperTrade } from "../../lib/db.js";
import { logger } from "../../lib/logger.js";
import { notifyAdmins } from "../../utils/adminAlerts.js";
import { nyClock } from "../autotrade/sessions.js";
import { nyDate, nyMinutes, orbSignal, sessionBars, type Bar5 } from "../robinhood/zeroDte.js";
import * as alpaca from "./client.js";
import { dailyExpiry, isExpiryDay, strikeStep } from "../options/watchlist.js";
import { projectTakeProfit, type Projection } from "./projection.js";
import { trailStop } from "../autotrade/trailing.js";
import { blendedScore, clampParams, describeLane, laneKey, laneStats, MAX_ENTRY_PRICE, MIN_ENTRY_PRICE, mutate, nextStage, replayDay, seedLanes, strikeWindow, type LaneParams, type LaneStats, type OptionBarsDay, type ReplayTrade, type Stage } from "./lanes.js";

export const LAB = {
  backtestSessions: Math.max(10, Number(process.env.ALPACA_LAB_SESSIONS) || 40),
  /** Active (non-retired) lanes kept at most. */
  maxActive: 90,
  childrenPerNight: 4,
  strikeStep: 1,
  /** Contracts per paper trade. */
  qty: 1,
  entryFillTimeoutMs: 2 * 60_000,
  flattenMin: 15 * 60 + 55,
} as const;

const status = { lastBacktestAt: null as number | null, lastLearnAt: null as number | null, lastError: null as string | null, running: false };
export function labStatus() {
  return { configured: alpaca.alpacaConfigured(), ...status };
}

// ── Data: underlying sessions + that day's 0DTE option bars ────────────────

const dayCache = new Map<string, { bars: Bar5[]; options: OptionBarsDay }>();

function isoDayBounds(date: string): { start: string; end: string } {
  // 09:25–16:05 New York, generously in UTC (13:00–21:30 covers EST and EDT).
  return { start: `${date}T13:00:00Z`, end: `${date}T21:30:00Z` };
}

async function sessionsFor(underlying: string, count: number): Promise<Array<{ date: string; bars: Bar5[]; options: OptionBarsDay }>> {
  // Weekly-expiry tickers only have a 0DTE day once a week: look back further.
  if (!dailyExpiry(underlying)) count = count * 3;
  const end = new Date();
  const start = new Date(end.getTime() - Math.ceil(count * 1.6 + 7) * 86_400_000);
  const all = await alpaca.stockBars(underlying, start.toISOString(), end.toISOString());
  const byDay = new Map<string, Bar5[]>();
  for (const b of all) (byDay.get(nyDate(b.t)) ?? byDay.set(nyDate(b.t), []).get(nyDate(b.t))!).push(b);
  const today = nyDate(Date.now());
  const dates = [...byDay.keys()].filter((d) => d < today).sort().slice(-count).filter((d) => isExpiryDay(underlying, d));
  const out: Array<{ date: string; bars: Bar5[]; options: OptionBarsDay }> = [];
  for (const date of dates) {
    const key = `${underlying}:${date}`;
    let hit = dayCache.get(key);
    if (!hit) {
      const bars = byDay.get(date)!;
      const px = bars[bars.length - 1]?.c ?? 100;
      const strikes = strikeWindow(bars, strikeStep(px), px * 0.02);
      const syms: Array<{ sym: string; strike: number; type: "call" | "put" }> = [];
      for (const k of strikes) for (const type of ["call", "put"] as const) syms.push({ sym: alpaca.occSymbol(underlying, date, type, k), strike: k, type });
      const { start: s, end: e } = isoDayBounds(date);
      const ob = await alpaca.optionBars(syms.map((x) => x.sym), s, e).catch(() => ({}) as Record<string, alpaca.AlpacaBar[]>);
      const options: OptionBarsDay = {};
      for (const x of syms) if (ob[x.sym]?.length) options[x.sym] = { strike: x.strike, type: x.type, bars: ob[x.sym]! };
      hit = { bars, options };
      if (Object.keys(options).length) dayCache.set(key, hit);
      if (dayCache.size > 400) dayCache.delete(dayCache.keys().next().value!);
    }
    if (Object.keys(hit.options).length) out.push({ date, ...hit });
  }
  return out;
}

// ── Lanes ───────────────────────────────────────────────────────────────────

/** Adds any seed lane that isn't there yet (new watchlist tickers get theirs). */
export async function ensureSeeded(): Promise<void> {
  const have = new Set(((await db.select().from(optionLanesTable)) as OptionLane[]).map((l) => laneKey(l.underlying, paramsOf(l))));
  for (const s of seedLanes()) {
    if (have.has(laneKey(s.underlying, s.params))) continue;
    await db.insert(optionLanesTable).values({ id: randomUUID(), underlying: s.underlying, params: s.params as any, stage: "study", note: describeLane(s.underlying, s.params) });
  }
}

const paramsOf = (l: OptionLane): LaneParams => clampParams(l.params as Partial<LaneParams>);

/** Backtests the given lanes (default: study lanes, and others older than a week). */
export async function backtestLanes(only?: string[]): Promise<number> {
  const lanes = (await db.select().from(optionLanesTable).where(ne(optionLanesTable.stage, "retired"))).filter((l: OptionLane) => {
    if (only) return only.includes(l.id);
    const at = (l.backtest as { at?: number } | null)?.at ?? 0;
    return l.stage === "study" || Date.now() - at > 7 * 86_400_000;
  });
  if (!lanes.length) return 0;
  const byU = new Map<string, OptionLane[]>();
  for (const l of lanes) (byU.get(l.underlying) ?? byU.set(l.underlying, []).get(l.underlying)!).push(l);
  for (const [u, ls] of byU) {
    const sessions = await sessionsFor(u, LAB.backtestSessions);
    for (const l of ls) {
      const p = paramsOf(l);
      const trades = sessions.map((s) => replayDay(s.bars, s.options, p)).filter((t): t is ReplayTrade => t !== null);
      const stats = laneStats(trades);
      const paper = (l.paper as LaneStats | null) ?? null;
      await db
        .update(optionLanesTable)
        .set({ backtest: { at: Date.now(), sessions: sessions.length, stats, recent: trades.slice(-10) } as any, score: blendedScore(stats, paper), updatedAt: new Date() })
        .where(eq(optionLanesTable.id, l.id));
    }
  }
  status.lastBacktestAt = Date.now();
  return lanes.length;
}

/** Nightly: paper stats, stage changes, breeding, backtests. */
export async function learn(): Promise<{ promoted: number; retired: number; born: number }> {
  await ensureSeeded();
  await backtestLanes();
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
    const next = nextStage(l.stage as Stage, bt, paper, recent);
    if (next.stage !== l.stage) {
      if (next.stage === "proven") promoted++;
      if (next.stage === "retired") retired++;
      notifyAdmins({ level: next.stage === "proven" ? "info" : "info", title: `Options lab: ${describeLane(l.underlying, paramsOf(l))} → ${next.stage}`, body: next.why, dedupeKey: `lab-stage:${l.id}:${next.stage}` });
    }
    await db.update(optionLanesTable).set({ stage: next.stage, paper: paper as any, score: blendedScore(bt, paper), note: next.why, updatedAt: new Date() }).where(eq(optionLanesTable.id, l.id));
  }
  const born = await breed();
  if (born.length) await backtestLanes(born);
  // New lanes that passed their backtest move to paper today.
  for (const l of (await db.select().from(optionLanesTable).where(inArray(optionLanesTable.id, born.length ? born : ["-"]))) as OptionLane[]) {
    const bt = ((l.backtest as { stats?: LaneStats } | null)?.stats ?? null) as LaneStats | null;
    const next = nextStage("study", bt, null);
    await db.update(optionLanesTable).set({ stage: next.stage, note: next.why, updatedAt: new Date() }).where(eq(optionLanesTable.id, l.id));
  }
  status.lastLearnAt = Date.now();
  return { promoted, retired, born: born.length };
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
  const parents = active.filter((l) => (l.score ?? 0) > 0).sort((a, b) => (b.score ?? 0) - (a.score ?? 0)).slice(0, 3);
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

/** The lane the live desk should follow: the highest-scoring proven lane. */
export async function bestProvenLane(): Promise<{ id: string; underlying: string; params: LaneParams; score: number } | null> {
  const [l] = await db.select().from(optionLanesTable).where(eq(optionLanesTable.stage, "proven")).orderBy(desc(optionLanesTable.score)).limit(1);
  return l ? { id: l.id, underlying: l.underlying, params: paramsOf(l), score: l.score ?? 0 } : null;
}

// ── Paper trading ───────────────────────────────────────────────────────────

const todayBars = new Map<string, { at: number; bars: Bar5[] }>();

async function liveBars(underlying: string, now: number): Promise<Bar5[]> {
  const hit = todayBars.get(underlying);
  if (hit && now - hit.at < 20_000) return hit.bars;
  const date = nyDate(now);
  const bars = sessionBars(await alpaca.stockBars(underlying, `${date}T13:00:00Z`, new Date(now).toISOString()));
  todayBars.set(underlying, { at: now, bars });
  return bars;
}

let entryBusy = false;
let exitBusy = false;

/** Every minute in the session: each paper/proven lane takes its first signal of the day. */
export async function paperEntries(now = Date.now()): Promise<void> {
  if (entryBusy || !alpaca.alpacaConfigured()) return;
  const { minutes, weekday } = nyClock(new Date(now));
  if (weekday < 1 || weekday > 5 || minutes < 9 * 60 + 45 || minutes > 14 * 60) return;
  entryBusy = true;
  try {
    const day = nyDate(now);
    const lanes = (await db.select().from(optionLanesTable).where(inArray(optionLanesTable.stage, ["paper", "proven"]))) as OptionLane[];
    if (!lanes.length) return;
    const tradedToday = new Set(((await db.select({ laneId: optionPaperTradesTable.laneId }).from(optionPaperTradesTable).where(eq(optionPaperTradesTable.day, day))) as Array<{ laneId: string }>).map((r) => r.laneId));
    const chains = new Map<string, alpaca.ChainQuote[]>();
    for (const l of lanes) {
      if (tradedToday.has(l.id) || !isExpiryDay(l.underlying, day)) continue;
      const p = paramsOf(l);
      if (minutes > p.cutoffMin) continue;
      const bars = (await liveBars(l.underlying, now)).filter((b) => b.t + 300_000 <= now);
      const sig = orbSignal(bars, p.cutoffMin, p.orbMinutes);
      if (!sig) continue;
      // Only act on a fresh signal (its candle closed in the last 10 minutes).
      if (now - (bars[sig.index]!.t + 300_000) > 10 * 60_000) continue;
      const ck = `${l.underlying}:${sig.side}`;
      const ch = chains.get(ck) ?? (await alpaca.chain(l.underlying, day, sig.side).catch(() => [] as alpaca.ChainQuote[]));
      chains.set(ck, ch);
      const pick = ch
        .filter((c) => c.ask >= MIN_ENTRY_PRICE && c.ask <= Math.min(p.priceCap, MAX_ENTRY_PRICE) && (sig.side === "call" ? c.strike >= sig.price - 0.5 : c.strike <= sig.price + 0.5))
        .sort((a, b) => Math.abs(a.strike - sig.price) - Math.abs(b.strike - sig.price))[0];
      tradedToday.add(l.id);
      const id = randomUUID();
      // Projection: chance the underlying reaches the target level by the time stop.
      const proj = pick ? projectTakeProfit({ type: sig.side, strike: pick.strike, spot: sig.price, price: pick.mid || pick.ask, entry: pick.ask, nowMin: minutes, timeStopMin: p.timeStopMin, tpPct: p.tpPct, slPct: p.slPct }) : null;
      const features = {
        signalMin: sig.closeMin,
        rangeHigh: sig.rangeHigh,
        rangeLow: sig.rangeLow,
        rangePct: ((sig.rangeHigh - sig.rangeLow) / sig.price) * 100,
        spot: sig.price,
        ...(pick ? { strike: pick.strike, distancePct: ((pick.strike - sig.price) / sig.price) * 100, bid: pick.bid, ask: pick.ask, spreadPct: pick.mid > 0 ? ((pick.ask - pick.bid) / pick.mid) * 100 : null, iv: pick.iv, delta: pick.delta, theta: pick.theta } : {}),
        minutesLeft: 16 * 60 - minutes,
        ...(proj ? { reachProb: Math.round(proj.reachProb * 100) / 100, spotForTarget: proj.spotForTargetAtStop, flatAtTimeStop: proj.flatAtTimeStop } : {}),
      };
      if (!pick) {
        await db.insert(optionPaperTradesTable).values({ id, laneId: l.id, day, underlying: l.underlying, contract: "-", side: sig.side, status: "failed", exitReason: `no ${sig.side} at or under $${p.priceCap.toFixed(2)}`, features: features as any });
        continue;
      }
      if (proj && p.minReachPct && proj.reachProb * 100 < p.minReachPct) {
        await db.insert(optionPaperTradesTable).values({ id, laneId: l.id, day, underlying: l.underlying, contract: pick.symbol, side: sig.side, status: "failed", exitReason: `skipped: ${Math.round(proj.reachProb * 100)}% chance to reach the target by the time stop (lane needs ${p.minReachPct}%)`, features: features as any });
        continue;
      }
      try {
        const o = await alpaca.placeOrder({ symbol: pick.symbol, qty: LAB.qty, side: "buy", limitPrice: pick.ask, clientId: `lab-${id}` });
        await db.insert(optionPaperTradesTable).values({ id, laneId: l.id, day, underlying: l.underlying, contract: pick.symbol, side: sig.side, qty: LAB.qty, status: "open", entryOrderId: o.id, entryPrice: o.filledAvgPrice, features: features as any });
        notifyAdmins({ level: "info", title: `Paper 0DTE buy: ${pick.symbol} @ ≤$${pick.ask.toFixed(2)}`, body: `${describeLane(l.underlying, p)}. ${l.underlying} closed ${sig.side === "call" ? "above" : "below"} its ${p.orbMinutes}m range (${sig.rangeLow.toFixed(2)}–${sig.rangeHigh.toFixed(2)}).`, email: process.env.ALPACA_LAB_EMAIL_EACH === "true", dedupeKey: `lab-buy:${id}` });
      } catch (err) {
        await db.insert(optionPaperTradesTable).values({ id, laneId: l.id, day, underlying: l.underlying, contract: pick.symbol, side: sig.side, status: "failed", exitReason: (err instanceof Error ? err.message : String(err)).slice(0, 200), features: features as any });
      }
    }
  } catch (err) {
    status.lastError = err instanceof Error ? err.message : String(err);
    logger.warn(`[options-lab] entries: ${status.lastError}`);
  } finally {
    entryBusy = false;
  }
}

/** Every 10 seconds: fills, targets, stops, time stops, end-of-day flatten. */
export async function paperExits(now = Date.now()): Promise<void> {
  if (exitBusy || !alpaca.alpacaConfigured()) return;
  exitBusy = true;
  try {
    const open = (await db.select().from(optionPaperTradesTable).where(eq(optionPaperTradesTable.status, "open"))) as OptionPaperTrade[];
    if (!open.length) return;
    const lanes = new Map(((await db.select().from(optionLanesTable).where(inArray(optionLanesTable.id, open.map((t) => t.laneId)))) as OptionLane[]).map((l) => [l.id, l]));
    const minutes = nyMinutes(now);
    // 1. Entry fills.
    for (const t of open.filter((x) => x.entryPrice === null && x.entryOrderId)) {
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
    for (const t of open.filter((x) => x.exitOrderId && x.status === "open")) {
      const o = await alpaca.getOrder(t.exitOrderId!);
      if (o.filledAvgPrice !== null && o.filledQty > 0) {
        const pnl = (o.filledAvgPrice - (t.entryPrice ?? 0)) * 100 * t.qty;
        await db.update(optionPaperTradesTable).set({ status: "closed", exitPrice: o.filledAvgPrice, pnlUsd: Math.round(pnl * 100) / 100, closedAt: new Date() }).where(eq(optionPaperTradesTable.id, t.id));
        notifyAdmins({ level: pnl >= 0 ? "info" : "warning", title: `Paper 0DTE ${pnl >= 0 ? "win" : "loss"}: ${t.contract} ${pnl >= 0 ? "+" : "−"}$${Math.abs(pnl).toFixed(0)}`, body: `${t.exitReason}: in $${(t.entryPrice ?? 0).toFixed(2)}, out $${o.filledAvgPrice.toFixed(2)}.`, email: process.env.ALPACA_LAB_EMAIL_EACH === "true", dedupeKey: `lab-exit:${t.id}` });
      }
    }
    // 3. Decide exits for filled, not-yet-exiting trades.
    const live = open.filter((x) => x.status === "open" && x.entryPrice !== null && !x.exitOrderId);
    if (!live.length) return;
    const quotes = await alpaca.latestQuotes([...new Set(live.map((t) => t.contract))]);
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
      const next = bid > 0 ? trailStop("buy", entry, risk, best, stop) : null;
      if (next !== null) stop = next;
      if (best !== t.bestPrice || stop !== t.trailStop) {
        await db.update(optionPaperTradesTable).set({ bestPrice: best, trailStop: stop }).where(eq(optionPaperTradesTable.id, t.id));
      }
      const trailed = stop > entry - risk + 1e-9;
      const why =
        minutes >= LAB.flattenMin ? "end-of-day flatten (0DTE)"
        : minutes >= p.timeStopMin ? "time stop"
        : bid > 0 && bid >= entry * (1 + p.tpPct / 100) ? `target +${p.tpPct}%`
        : bid > 0 && bid <= stop ? (trailed ? `trailing stop (locked ${stop >= entry ? "+" : ""}${(((stop - entry) / entry) * 100).toFixed(0)}%)` : `stop −${p.slPct}%`)
        : null;
      if (!why) continue;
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

/** Projection widget data for an open paper trade (or the latest one). */
export async function projectionFor(tradeId: string): Promise<{ trade: OptionPaperTrade; projection: Projection; spot: number; bid: number | null; nowMin: number } | null> {
  const [t] = (await db.select().from(optionPaperTradesTable).where(eq(optionPaperTradesTable.id, tradeId))) as OptionPaperTrade[];
  if (!t || t.contract === "-" || t.entryPrice === null) return null;
  const [l] = (await db.select().from(optionLanesTable).where(eq(optionLanesTable.id, t.laneId))) as OptionLane[];
  const p = l ? paramsOf(l) : clampParams({});
  const occ = alpaca.parseOcc(t.contract);
  if (!occ) return null;
  const now = Date.now();
  const bars = await liveBars(t.underlying, now);
  const spot = bars[bars.length - 1]?.c ?? Number((t.features as { spot?: number } | null)?.spot ?? 0);
  const q = (await alpaca.latestQuotes([t.contract]).catch(() => ({}) as Record<string, { bid: number; ask: number }>))[t.contract];
  const mid = q && q.bid > 0 && q.ask > 0 ? (q.bid + q.ask) / 2 : t.entryPrice;
  const nowMin = Math.min(Math.max(nyMinutes(now), 9 * 60 + 30), p.timeStopMin - 5);
  const projection = projectTakeProfit({ type: occ.type, strike: occ.strike, spot, price: mid, entry: t.entryPrice, nowMin, timeStopMin: p.timeStopMin, tpPct: p.tpPct, slPct: p.slPct, stop: t.trailStop });
  return { trade: t, projection, spot, bid: q?.bid ?? null, nowMin };
}

// ── Schedule ────────────────────────────────────────────────────────────────

let started = false;
let learnedDay = "";

export function startOptionsLab(): void {
  if (started) return;
  started = true;
  if (!alpaca.alpacaConfigured()) {
    logger.info("[options-lab] off: add ALPACA_API_KEY_ID and ALPACA_API_SECRET_KEY (paper) in Railway");
  } else {
    // First run: seed the lanes and backtest them now, so passing lanes can
    // paper trade from the next session instead of waiting for tonight.
    setTimeout(async () => {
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
  setInterval(() => {
    const now = new Date();
    const { minutes, weekday } = nyClock(now);
    const day = nyDate(now.getTime());
    if (!alpaca.alpacaConfigured() || status.running || learnedDay === day || weekday < 1 || weekday > 5 || minutes < 16 * 60 + 30) return;
    learnedDay = day;
    void runLearn();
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
    notifyAdmins({
      level: "info",
      title: `Options lab day: ${todays.length} paper trades, ${pnl >= 0 ? "+" : "−"}$${Math.abs(pnl).toFixed(0)}`,
      body: `${lanes.filter((l) => l.stage === "proven").length} proven, ${lanes.filter((l) => l.stage === "paper").length} paper, ${lanes.filter((l) => l.stage === "study").length} in study. Tonight: ${r.promoted} promoted, ${r.retired} retired, ${r.born} new variants.`,
      email: true,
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
