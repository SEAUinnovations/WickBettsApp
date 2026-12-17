// The stock bot: strategy lanes on stocks, traded through the user's own
// Robinhood Agentic account (official MCP, called from code; no AI in the loop).
//
//   Lanes      playbook × ticker, graded once a day on Robinhood's hourly bars
//              (the same playbooks and grading as the Futures bot; long only,
//              since Agentic accounts can't short). Best lane per ticker trades.
//   DEMO       paper trades at Robinhood's prices, on a paper account you size.
//   LIVE       real limit orders in the Agentic account, after the paper record
//              passes STOCK_GATE. Entries wait for your Approve tap by default
//              ("propose"); stop exits always go straight through.
//   Stops      your stop % below entry; moved to break-even once up your %.
//              Watched in code every few minutes in US regular hours (not a
//              resting broker order, so a gap can fill below the stop).
//   Money      you deposit into the Agentic account; the bot uses its buying power.

import { randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { db, stockBotTable, stockLanesTable, stockOrdersTable, stockPositionsTable, type StockLane, type StockOrder, type StockPosition } from "../../lib/db.js";
import { logger } from "../../lib/logger.js";
import { notifyAdmins } from "../../utils/adminAlerts.js";
import { nyClock } from "../autotrade/sessions.js";
import { PLAYBOOKS, evaluatorForPlaybook, gradeLane, simulateLane, stageFor, type Playbook, type Stage } from "../autotrade/pipeline.js";
import type { Bar } from "../autotrade/strategy.js";
import { loadConnection } from "../robinhood/connection.js";
import { stockLaneBasis, asBasis, type TradeBasis } from "../tradeBasis.js";
import { brokerPositions, hourlyBars, placeOrder, portfolio, quotes, type Quote } from "./robinhoodData.js";
import { liveGate, limitFor, nextStop, settingsOf, sharesFor, stopFor, usRegularHours, type StockSettings } from "./stockRules.js";

const ROW = "main";
const TICK_MS = 5 * 60_000;
const REGRADE_MS = 20 * 3_600_000;
/** Hourly playbooks reused from the Futures bot (pattern lanes need 5m bars). */
export const STOCK_PLAYBOOKS: Playbook[] = PLAYBOOKS.filter((p) => p.timeframe === "1H" && p.type !== "mtf_pattern");

export const autoAllowed = () => process.env.STOCK_BOT_ALLOW_AUTO === "true";

// ── Settings row ──────────────────────────────────────────────────────────

export async function loadBot() {
  const [row] = await db.select().from(stockBotTable).where(eq(stockBotTable.id, ROW)).limit(1);
  if (row) return row;
  await db.insert(stockBotTable).values({ id: ROW, settings: {} as any }).onConflictDoNothing();
  const [fresh] = await db.select().from(stockBotTable).where(eq(stockBotTable.id, ROW)).limit(1);
  return fresh!;
}

export async function getSettings(): Promise<StockSettings> {
  return settingsOf((await loadBot()).settings);
}

export async function saveSettings(patch: Partial<StockSettings>): Promise<StockSettings> {
  const cur = await getSettings();
  const next = settingsOf({ ...cur, ...patch });
  await db.update(stockBotTable).set({ settings: next as any, updatedAt: new Date() }).where(eq(stockBotTable.id, ROW));
  return next;
}

async function saveRun(run: Record<string, unknown>, error: string | null) {
  await db.update(stockBotTable).set({ lastRunAt: new Date(), lastRun: run as any, lastError: error, updatedAt: new Date() }).where(eq(stockBotTable.id, ROW));
}

// ── Lanes ─────────────────────────────────────────────────────────────────

/** Long-only version of a playbook (Agentic accounts can't short). */
function longOnly(pb: Playbook, symbol: string) {
  const ev = evaluatorForPlaybook(pb, symbol);
  return { ...ev, evaluate: (b: Bar[]) => { const idea = ev.evaluate(b); return idea && idea.side === "buy" ? idea : null; } };
}

/** Grades every playbook × ticker on Robinhood hourly bars; best lane per ticker is switched on. */
export async function gradeLanes(settings: StockSettings, now = Date.now()): Promise<{ graded: number; trading: number; errors: string[] }> {
  const errors: string[] = [];
  const results: Array<{ id: string; symbol: string; playbook: string; stage: Stage; why: string; stats: unknown; score: number }> = [];
  for (const symbol of settings.tickers) {
    let bars: Bar[];
    try {
      bars = (await hourlyBars(symbol)).filter((b) => b.t + 3_600_000 <= now);
    } catch (err) {
      errors.push(`${symbol}: ${err instanceof Error ? err.message : String(err)}`);
      if (errors.length >= 5 && !results.length) break; // the tool itself is failing
      continue;
    }
    for (const pb of STOCK_PLAYBOOKS) {
      const id = `${pb.key}|${symbol}`;
      if (bars.length < 120) {
        results.push({ id, symbol, playbook: pb.key, stage: "learning", why: `only ${bars.length} hourly bars from Robinhood`, stats: null, score: -Infinity });
        continue;
      }
      // Half-cent spread on stocks; long only.
      const trades = await simulateLane(bars, pb, { spread: bars.at(-1)!.c * 0.0005, evaluator: longOnly(pb, symbol), symbol });
      const stats = gradeLane(trades, now);
      let { stage, why } = stageFor(stats);
      if (stage === "benched") stage = "retired";
      results.push({ id, symbol, playbook: pb.key, stage, why, stats, score: stats.score });
    }
  }
  // Best qualifying lane per ticker trades.
  const best = new Map<string, string>();
  for (const r of results) {
    if (r.stage !== "active" && r.stage !== "probation") continue;
    const cur = results.find((x) => x.id === best.get(r.symbol));
    if (!cur || r.score > cur.score) best.set(r.symbol, r.id);
  }
  const stamp = new Date(now);
  for (const r of results) {
    const enabled = best.get(r.symbol) === r.id;
    await db
      .insert(stockLanesTable)
      .values({ id: r.id, symbol: r.symbol, playbook: r.playbook, stage: r.stage, stageReason: r.why, stats: r.stats as any, enabled, gradedAt: stamp, updatedAt: stamp })
      .onConflictDoUpdate({ target: stockLanesTable.id, set: { stage: r.stage, stageReason: r.why, stats: r.stats as any, enabled, gradedAt: stamp, updatedAt: stamp } });
  }
  await db.update(stockBotTable).set({ lastGradedAt: stamp }).where(eq(stockBotTable.id, ROW));
  return { graded: results.length, trading: best.size, errors };
}

// ── Accounts ──────────────────────────────────────────────────────────────

async function openPositions(mode: "paper" | "live"): Promise<StockPosition[]> {
  return (await db.select().from(stockPositionsTable).where(and(eq(stockPositionsTable.status, "open"), eq(stockPositionsTable.mode, mode)))) as StockPosition[];
}

async function closedPositions(mode: "paper" | "live"): Promise<StockPosition[]> {
  return (await db.select().from(stockPositionsTable).where(and(eq(stockPositionsTable.status, "closed"), eq(stockPositionsTable.mode, mode))).orderBy(desc(stockPositionsTable.closedAt))) as StockPosition[];
}

/** Paper account: start + closed P&L + open P&L at current quotes. */
export async function paperEquity(settings: StockSettings, q: Map<string, Quote>): Promise<{ equity: number; cash: number }> {
  const closed = await closedPositions("paper");
  const open = await openPositions("paper");
  const realized = closed.reduce((a, p) => a + (p.pnl ?? 0), 0);
  const invested = open.reduce((a, p) => a + p.qty * p.entryPrice, 0);
  const openValue = open.reduce((a, p) => a + p.qty * (q.get(p.symbol)?.last ?? p.entryPrice), 0);
  const cash = settings.paperStartUsd + realized - invested;
  return { equity: cash + openValue, cash };
}

// ── Orders and positions ──────────────────────────────────────────────────

/** A stock lane's stat card, titled with its playbook's name (tradeBasis.ts). */
function laneCard(lane: StockLane, why: string | null, asOf: "entry" | "current"): TradeBasis {
  const pb = STOCK_PLAYBOOKS.find((p) => p.key === lane.playbook);
  return { ...stockLaneBasis(lane, why, asOf), title: `${pb ? `${pb.name} · ${pb.timeframe}` : lane.playbook} · ${lane.symbol}` };
}

async function recordOpen(mode: "paper" | "live", o: { symbol: string; qty: number; price: number; stop: number; laneId: string | null; brokerOrderId?: string | null; basis?: TradeBasis | null }) {
  const id = randomUUID();
  await db.insert(stockPositionsTable).values({ id, mode, symbol: o.symbol, laneId: o.laneId, qty: o.qty, entryPrice: o.price, stopPrice: o.stop, brokerOrderId: o.brokerOrderId ?? null, basis: o.basis ?? null, status: "open" } as any);
  return id;
}

async function recordClose(p: StockPosition, price: number, reason: string) {
  const pnl = (price - p.entryPrice) * p.qty;
  await db.update(stockPositionsTable).set({ status: "closed", exitPrice: price, exitReason: reason, pnl, closedAt: new Date() }).where(eq(stockPositionsTable.id, p.id));
  return pnl;
}

/** Places a LIVE buy (after Robinhood's review) and records the position. */
async function liveBuy(o: { symbol: string; qty: number; quote: Quote; stop: number; laneId: string | null; basis?: TradeBasis | null }): Promise<string> {
  const limitPrice = limitFor("buy", o.quote);
  const r = await placeOrder({ symbol: o.symbol, side: "buy", quantity: o.qty, limitPrice });
  return recordOpen("live", { symbol: o.symbol, qty: o.qty, price: limitPrice, stop: o.stop, laneId: o.laneId, brokerOrderId: r.orderId, basis: o.basis });
}

/** Sells a LIVE position at a marketable limit and closes the record. */
async function liveSell(p: StockPosition, quote: Quote, reason: string): Promise<number> {
  const limitPrice = limitFor("sell", quote);
  await placeOrder({ symbol: p.symbol, side: "sell", quantity: p.qty, limitPrice });
  return recordClose(p, limitPrice, reason);
}

/** Approve a pending LIVE order (your tap). */
export async function approveOrder(id: string): Promise<StockOrder> {
  const [o] = (await db.select().from(stockOrdersTable).where(eq(stockOrdersTable.id, id)).limit(1)) as StockOrder[];
  if (!o) throw new Error("Order not found");
  if (o.status !== "pending") throw new Error(`This order is already ${o.status}`);
  if (Date.now() - new Date(o.createdAt).getTime() > 30 * 60_000) {
    await db.update(stockOrdersTable).set({ status: "expired", decidedAt: new Date() }).where(eq(stockOrdersTable.id, id));
    throw new Error("This order expired (older than 30 minutes); the bot will propose again if the setup still holds");
  }
  const q = (await quotes([o.symbol])).get(o.symbol);
  if (!q) throw new Error(`No Robinhood quote for ${o.symbol} right now`);
  try {
    if (o.action === "buy") {
      // Snapshot the lane now: your approval is when the bot actually buys.
      const [lane] = o.laneId ? ((await db.select().from(stockLanesTable).where(eq(stockLanesTable.id, o.laneId)).limit(1)) as StockLane[]) : [];
      const basis = lane ? laneCard(lane, o.reason, "entry") : null;
      const positionId = await liveBuy({ symbol: o.symbol, qty: o.qty, quote: q, stop: o.stopPrice ?? stopFor(q.last, (await getSettings()).stopPct), laneId: o.laneId, basis });
      await db.update(stockOrdersTable).set({ status: "placed", positionId, decidedAt: new Date(), result: { price: limitFor("buy", q) } as any }).where(eq(stockOrdersTable.id, id));
    } else {
      const [p] = (await db.select().from(stockPositionsTable).where(eq(stockPositionsTable.id, o.positionId ?? "")).limit(1)) as StockPosition[];
      if (!p || p.status !== "open") throw new Error("That position is already closed");
      const pnl = await liveSell(p, q, o.reason ?? "approved sell");
      await db.update(stockOrdersTable).set({ status: "placed", decidedAt: new Date(), result: { pnl } as any }).where(eq(stockOrdersTable.id, id));
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await db.update(stockOrdersTable).set({ status: "failed", decidedAt: new Date(), result: { error: msg } as any }).where(eq(stockOrdersTable.id, id));
    throw err;
  }
  const [done] = (await db.select().from(stockOrdersTable).where(eq(stockOrdersTable.id, id)).limit(1)) as StockOrder[];
  return done!;
}

export async function declineOrder(id: string): Promise<void> {
  await db.update(stockOrdersTable).set({ status: "declined", decidedAt: new Date() }).where(and(eq(stockOrdersTable.id, id), eq(stockOrdersTable.status, "pending")));
}

/** Close one position now (your tap): paper at the quote, live with a sell order. */
export async function closePosition(id: string): Promise<number> {
  const [p] = (await db.select().from(stockPositionsTable).where(eq(stockPositionsTable.id, id)).limit(1)) as StockPosition[];
  if (!p || p.status !== "open") throw new Error("Position not found or already closed");
  const q = (await quotes([p.symbol])).get(p.symbol);
  if (!q) throw new Error(`No Robinhood quote for ${p.symbol} right now`);
  return p.mode === "live" ? liveSell(p, q, "closed by you") : recordClose(p, q.bid ?? q.last, "closed by you");
}

// ── One pass ──────────────────────────────────────────────────────────────

export const stockStatus = { running: false, lastPassAt: 0 };

/** One pass: regrade if due, manage stops, look for entries. */
export async function runStockPass(now = new Date(), opts: { force?: boolean } = {}): Promise<Record<string, unknown>> {
  const settings = await getSettings();
  const run: Record<string, unknown> = { at: now.toISOString(), mode: settings.mode };
  if (!settings.enabled && !opts.force) return { ...run, skipped: "bot off" };
  const conn = await loadConnection();
  if (!conn.tokenCiphertext) return { ...run, skipped: "Robinhood not connected" };
  const { weekday, minutes } = nyClock(now);
  const bot = await loadBot();

  // Daily regrade (any time; uses history only).
  if (opts.force || !bot.lastGradedAt || now.getTime() - new Date(bot.lastGradedAt).getTime() > REGRADE_MS) {
    run.grading = await gradeLanes(settings, now.getTime());
  }
  if (!usRegularHours(weekday, minutes) && !opts.force) return { ...run, skipped: run.grading ? undefined : "market closed" };

  const mode = settings.mode;
  // LIVE needs a proven paper record.
  const gate = liveGate(await closedPositions("paper"));
  if (mode === "live" && !gate.ready) return { ...run, skipped: "LIVE locked: the paper record hasn't passed yet", gate };

  const lanes = ((await db.select().from(stockLanesTable).where(eq(stockLanesTable.enabled, true))) as StockLane[]).filter((l) => (mode === "live" ? l.stage === "active" : l.stage === "active" || l.stage === "probation"));
  const open = await openPositions(mode);
  const symbols = [...new Set([...open.map((p) => p.symbol), ...lanes.map((l) => l.symbol)])];
  const q = await quotes(symbols);

  // 1. Stops: break-even once up; exit at the stop (always, even in propose mode).
  const exits: string[] = [];
  for (const p of open) {
    const quote = q.get(p.symbol);
    if (!quote) continue;
    const stop = nextStop(p, quote.last, settings.breakEvenPct);
    if (stop !== p.stopPrice) await db.update(stockPositionsTable).set({ stopPrice: stop }).where(eq(stockPositionsTable.id, p.id));
    if (quote.last <= stop) {
      try {
        const pnl = mode === "live" ? await liveSell({ ...p, stopPrice: stop }, quote, stop >= p.entryPrice ? "break-even stop" : "stop") : await recordClose(p, Math.min(quote.bid ?? quote.last, quote.last), stop >= p.entryPrice ? "break-even stop" : "stop");
        exits.push(`${p.symbol} ${pnl >= 0 ? "+" : "−"}$${Math.abs(pnl).toFixed(2)}`);
        notifyAdmins({ level: mode === "live" ? "warning" : "info", title: `Stock bot ${mode === "live" ? "LIVE" : "paper"} stop: ${p.symbol}`, body: `Sold ${p.qty} at about $${quote.last.toFixed(2)} (${pnl >= 0 ? "+" : "−"}$${Math.abs(pnl).toFixed(2)}).`, live: mode === "live", digest: mode !== "live", dedupeKey: `stock-stop:${p.id}` });
      } catch (err) {
        exits.push(`${p.symbol} sell failed: ${err instanceof Error ? err.message : String(err)}`);
        notifyAdmins({ level: "critical", title: `Stock bot couldn't sell ${p.symbol} at its stop`, body: err instanceof Error ? err.message : String(err), live: mode === "live", dedupeKey: `stock-stopfail:${p.id}` });
      }
    }
  }
  run.exits = exits;

  // LIVE: drop records of positions you sold yourself in Robinhood.
  if (mode === "live") {
    const held = new Set((await brokerPositions().catch(() => [])).map((b) => b.symbol));
    for (const p of await openPositions("live")) if (held.size && !held.has(p.symbol)) await recordClose(p, q.get(p.symbol)?.last ?? p.entryPrice, "sold outside the bot");
  }

  // 2. Entries.
  const stillOpen = await openPositions(mode);
  const room = settings.maxPositions - stillOpen.length;
  const entries: string[] = [];
  if (room > 0) {
    const acct = mode === "live" ? await portfolio() : await paperEquity(settings, q).then((p) => ({ buyingPower: p.cash, totalValue: p.equity }));
    const equity = acct.totalValue ?? 0;
    let cash = acct.buyingPower ?? 0;
    const pendingSyms = new Set(((await db.select().from(stockOrdersTable).where(eq(stockOrdersTable.status, "pending"))) as StockOrder[]).map((o) => o.symbol));
    for (const lane of lanes) {
      if (entries.length >= room) break;
      if (stillOpen.some((p) => p.symbol === lane.symbol) || pendingSyms.has(lane.symbol)) continue;
      const pb = STOCK_PLAYBOOKS.find((p) => p.key === lane.playbook);
      const quote = q.get(lane.symbol);
      if (!pb || !quote) continue;
      let bars: Bar[];
      try {
        bars = (await hourlyBars(lane.symbol)).filter((b) => b.t + 3_600_000 <= now.getTime());
      } catch {
        continue;
      }
      const ev = longOnly(pb, lane.symbol);
      const idea = bars.length > ev.warmup ? ev.evaluate(bars.slice(-ev.window)) : null;
      // Only a signal on the latest closed bar counts.
      if (!idea || idea.barTime < bars.at(-1)!.t) continue;
      // Probation lanes trade half size on paper.
      const riskPct = lane.stage === "probation" ? settings.riskPct / 2 : settings.riskPct;
      const qty = sharesFor({ equity, buyingPower: cash, price: quote.ask ?? quote.last, stopPct: settings.stopPct, riskPct, maxPositionPct: settings.maxPositionPct, fractional: false });
      if (!qty) continue;
      const price = quote.ask ?? quote.last;
      const stop = stopFor(price, settings.stopPct);
      const why = `${pb.name} 1H on ${lane.symbol}`;
      // The lane's stat card as it stands right now, kept with the position.
      const basis = laneCard(lane, `${why}: ${idea.reason}`, "entry");
      if (mode === "paper") {
        await recordOpen("paper", { symbol: lane.symbol, qty, price, stop, laneId: lane.id, basis });
        entries.push(`paper buy ${qty} ${lane.symbol} @ ${price.toFixed(2)}`);
        notifyAdmins({ level: "info", title: `Stock bot paper buy: ${qty} ${lane.symbol}`, body: `${why}. Stop $${stop.toFixed(2)} (${settings.stopPct}% below).`, digest: true, dedupeKey: `stock-paper:${lane.id}:${idea.barTime}` });
      } else if (settings.approval === "auto" && autoAllowed()) {
        try {
          await liveBuy({ symbol: lane.symbol, qty, quote, stop, laneId: lane.id, basis });
          entries.push(`LIVE buy ${qty} ${lane.symbol}`);
          notifyAdmins({ level: "warning", title: `Stock bot LIVE buy: ${qty} ${lane.symbol}`, body: `${why}. Stop $${stop.toFixed(2)}.`, live: true, dedupeKey: `stock-live:${lane.id}:${idea.barTime}` });
        } catch (err) {
          entries.push(`LIVE buy ${lane.symbol} failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      } else {
        await db.insert(stockOrdersTable).values({ id: randomUUID(), action: "buy", symbol: lane.symbol, qty, limitPrice: limitFor("buy", quote), stopPrice: stop, laneId: lane.id, reason: why, status: "pending" } as any);
        entries.push(`proposed LIVE buy ${qty} ${lane.symbol}`);
        notifyAdmins({ level: "warning", email: true, title: `Stock bot: approve buying ${qty} ${lane.symbol}?`, body: `${why}. About $${(qty * price).toFixed(0)}, stop $${stop.toFixed(2)}. Open the Stock bot panel to approve (30 minutes).`, live: true, dedupeKey: `stock-propose:${lane.id}:${idea.barTime}` });
      }
      cash -= qty * price;
    }
  }
  run.entries = entries;
  return run;
}

/** Called on a timer: one pass every 5 minutes; never overlaps. */
export function startStockBot(): void {
  const tick = async () => {
    if (stockStatus.running) return;
    stockStatus.running = true;
    let run: Record<string, unknown> = {};
    let error: string | null = null;
    try {
      run = await runStockPass();
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
      logger.warn(`[stocks] pass failed: ${error}`);
    } finally {
      stockStatus.running = false;
      stockStatus.lastPassAt = Date.now();
      if (run.skipped !== "bot off") await saveRun(run, error).catch(() => undefined);
    }
  };
  setTimeout(() => void tick(), 60_000);
  setInterval(() => void tick(), TICK_MS);
}

/** Everything the app's Stock bot panel shows. */
export async function stockOverview() {
  const bot = await loadBot();
  const settings = settingsOf(bot.settings);
  const conn = await loadConnection();
  const lanes = (await db.select().from(stockLanesTable)) as StockLane[];
  const positions = (await db.select().from(stockPositionsTable).orderBy(desc(stockPositionsTable.openedAt)).limit(200)) as StockPosition[];
  const orders = (await db.select().from(stockOrdersTable).orderBy(desc(stockOrdersTable.createdAt)).limit(50)) as StockOrder[];
  const paperClosed = positions.filter((p) => p.mode === "paper" && p.status === "closed");
  const symbols = [...new Set(positions.filter((p) => p.status === "open").map((p) => p.symbol))];
  const q = conn.tokenCiphertext && symbols.length ? await quotes(symbols).catch(() => new Map<string, Quote>()) : new Map<string, Quote>();
  const paper = await paperEquity(settings, q);
  const live = conn.tokenCiphertext && settings.mode === "live" ? await portfolio().catch(() => null) : null;
  const laneById = new Map(lanes.map((l) => [l.id, l]));
  const withPrice = (p: StockPosition) => {
    const last = q.get(p.symbol)?.last ?? null;
    // Open positions carry their lane's stat card (tradeBasis.ts): the reason the bot bought.
    const lane = p.status === "open" && p.laneId ? laneById.get(p.laneId) : undefined;
    const why = p.status === "open" ? orders.find((o) => o.positionId === p.id && o.action === "buy")?.reason ?? null : null;
    // The snapshot taken when it bought; older positions show the lane's latest grading.
    const basis = p.status !== "open" ? null : asBasis(p.basis) ?? (lane ? laneCard(lane, why, "current") : null);
    return { ...p, last, openPnl: p.status === "open" && last !== null ? (last - p.entryPrice) * p.qty : null, basis };
  };
  return {
    settings,
    connected: !!conn.tokenCiphertext,
    autoAllowed: autoAllowed(),
    lastRunAt: bot.lastRunAt,
    lastRun: bot.lastRun,
    lastError: bot.lastError,
    lastGradedAt: bot.lastGradedAt,
    gate: liveGate(paperClosed),
    paper: { startUsd: settings.paperStartUsd, equity: paper.equity, cash: paper.cash, realized: paperClosed.reduce((a, p) => a + (p.pnl ?? 0), 0) },
    live,
    lanes: lanes.sort((a, b) => Number(b.enabled) - Number(a.enabled) || a.symbol.localeCompare(b.symbol)),
    positions: positions.map(withPrice),
    orders,
    playbooks: STOCK_PLAYBOOKS.map((p) => ({ key: p.key, name: p.name })),
  };
}
