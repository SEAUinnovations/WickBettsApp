// The prop firm bot: trades a Lucid account (on Tradovate) with the GenesisFX
// playbooks at 1:2 / 1:3 / 1:4, inside the account's own Lucid rules.
//
// Every minute (runner.ts tick) for each enabled prop account:
//   1. reads balance/equity, rolls Lucid's trading day (6 PM–4:45 PM ET),
//      updates the EOD/intraday peak that drives the Max Loss Limit
//   2. computes the guard status (guard.ts): MLL room, loss budget, profit
//      cap, max contracts, goal progress
//   3. manages open trades: hold ≥ minHoldSec, then sets the real target and
//      trails from the first profit; flat by 4:40 PM ET; flat before red-folder
//      news on LucidDaily funded; flat and done for the day at the loss budget
//   4. looks for entries on the tradable lanes, best pass odds first, through
//      the guard, the desk bus and the GenesisFX confluence gates (SMA, volume,
//      market context), sized by the risk that gives the best pass odds
// A 5-second loop between ticks ends holds on time (moves the parked target
// to the real one), so the 2-minute rule doesn't wait for the next minute.

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { db, autotradeAccountsTable, autotradeTradesTable, type AutotradeAccount, type PropLane } from "../../../lib/db.js";
import { logger } from "../../../lib/logger.js";
import { notifyAdmins } from "../../../utils/adminAlerts.js";
import { deskSnapshot, marketOf, syncAccount } from "../../deskBus.js";
import { blackoutAt, contextVerdict, highImpactEvents, intermarketVeto, symbolView } from "../context.js";
import { inputsAt, latestContext } from "../contextAgents.js";
import { FUTURES_ROOT, contractFor, lastFuturesPrice, startDatabento } from "../databento.js";
import { smaGate, smaSettings } from "../sma.js";
import type { CanonSymbol } from "../symbols.js";
import { trailStop } from "../trailing.js";
import { contractsFor, roundTrip, toTick, type TradovateClient, type TvPosition } from "../tradovate.js";
import { smaConfluenceFutures, tradovateClientFor } from "../tradovateRunner.js";
import { volumeBlocks, volumeConfluence } from "../volume.js";
import { logEvent } from "../runner.js";
import { isLucidPlan, isSize, lucidRules, type PropOptions, type PropRuleSet } from "./lucid.js";
import {
  SAFETY,
  breakEvenStop,
  canAct,
  capRoom,
  cushionOf,
  checkEntry,
  holdSafeStop,
  holdSecFor,
  initialState,
  noteAction,
  orderPreview,
  parkedTarget,
  rollDay,
  status,
  type DeskLeg,
  type OpenLeg,
  type PropState,
  type PropStatus,
} from "./guard.js";
import { bestRisk, type Odds } from "./quant.js";
import { PROP_RRS, allPropLanes, gradePropLanes, propLaneIdea, tradableLanes } from "./lanes.js";

// ── Account config ──────────────────────────────────────────────────────────

export interface PropSettings {
  /** Minimum hold before taking profit or trailing into profit (default 120 s). */
  minHoldSec?: number;
  /**
   * "immediate" (default): the strategy stop is on the broker from the fill.
   * "after_hold": a wider safety stop during the hold, the strategy stop after it.
   */
  stopMode?: "immediate" | "after_hold";
  maxEntriesPerDay?: number;
  /** Which R:R lanes this account may use (default 2, 3, 4). */
  rrs?: number[];
  /** Upper limit on $ risk per trade (the optimizer picks below it). */
  maxRiskUsd?: number;
}

export function isProp(a: Pick<AutotradeAccount, "propFirm">): boolean {
  return !!a.propFirm;
}

export function propRulesOf(a: AutotradeAccount): PropRuleSet | null {
  if (a.propFirm !== "lucid" || !isLucidPlan(a.propPlan) || !isSize(a.propSize)) return null;
  const phase = a.propPhase === "funded" ? "funded" : "eval";
  try {
    return lucidRules(a.propPlan, a.propPlan === "direct" ? "funded" : phase, a.propSize, (a.propOptions as PropOptions) ?? {});
  } catch {
    return null;
  }
}

export function settingsOf(a: AutotradeAccount): Required<Omit<PropSettings, "maxRiskUsd">> & { maxRiskUsd: number | null } {
  const s = (a.propSettings as PropSettings | null) ?? {};
  const rrs = Array.isArray(s.rrs) ? s.rrs.filter((r) => (PROP_RRS as readonly number[]).includes(r)) : [];
  return {
    minHoldSec: holdSecFor(s.minHoldSec),
    stopMode: s.stopMode === "after_hold" ? "after_hold" : "immediate",
    maxEntriesPerDay: Math.max(1, Math.min(SAFETY.maxEntriesPerDay, Number(s.maxEntriesPerDay) || 4)),
    rrs: rrs.length ? rrs : [...PROP_RRS],
    maxRiskUsd: Number(s.maxRiskUsd) > 0 ? Number(s.maxRiskUsd) : null,
  };
}

// ── Open-trade tracking ─────────────────────────────────────────────────────

interface Tracked {
  laneId: string;
  rr: number;
  symbol: CanonSymbol;
  contract: string;
  contractId: number;
  side: "buy" | "sell";
  qty: number;
  entry: number;
  /** Strategy stop distance in points (1R). */
  riskPts: number;
  riskUsd: number;
  initialStop: number;
  stop: number;
  /** Strategy stop (differs from stop during an after_hold safety stop). */
  strategyStop: number;
  target: number;
  targetSet: boolean;
  best: number;
  openedAt: number;
  holdUntil: number;
  why: string;
  /** Entry re-anchored to the broker's average fill price. */
  filled?: boolean;
}
const tracked = new Map<string, Tracked>(); // `${acctId}:${contractId}`
const lastSignal = new Map<string, number>(); // `${acctId}:${laneId}` → bar time
const accounts = new Map<string, AutotradeAccount>();
const oddsCache = new Map<string, { at: number; riskUsd: number; odds: Odds } | null>();
const lastStatus = new Map<string, { at: number; status: PropStatus; rules: string }>();

export function propStatusOf(accountId: string) {
  return lastStatus.get(accountId) ?? null;
}
export function trackedFor(accountId: string) {
  return [...tracked.values()].filter((t) => tracked.get(`${accountId}:${t.contractId}`) === t);
}

async function saveState(acct: AutotradeAccount, state: PropState): Promise<void> {
  state = { ...state, open: trackedFor(acct.id) };
  acct.propState = state as any;
  await db.update(autotradeAccountsTable).set({ propState: state as any, updatedAt: new Date() }).where(eq(autotradeAccountsTable.id, acct.id));
}

function stateOf(acct: AutotradeAccount, rules: PropRuleSet, balance: number): PropState {
  const s = acct.propState as PropState | null;
  return s && typeof s.startBalance === "number" && s.startBalance === rules.startBalance ? s : initialState(rules, balance);
}

// ── Tick ────────────────────────────────────────────────────────────────────

/**
 * One pass over a prop account. `observe` (bot off): keeps the rule
 * bookkeeping current (day closes, EOD/intraday peaks, status) and finishes
 * the bot's own open trades (holds, trailing, break-even), but opens nothing
 * and flattens nothing: hand trading on the account still updates the MLL.
 */
export async function tickPropAccount(acct: AutotradeAccount, now: Date, opts: { observe?: boolean } = {}): Promise<void> {
  const rules = propRulesOf(acct);
  if (!rules) throw new Error("Prop account has no valid Lucid plan/phase/size: set it on the account card");
  startDatabento();
  startFastLoop();
  accounts.set(acct.id, acct);
  const set = settingsOf(acct);
  const client = tradovateClientFor(acct);
  const accountId = Number(acct.brokerAccountId);
  const nowMs = now.getTime();
  void gradePropLanes().catch(() => undefined);

  const eq0 = await client.getEquity(accountId);
  if (eq0.equity === null) throw new Error("Could not read account equity from Tradovate");
  const equity = eq0.equity;
  const balance = equity - (eq0.openPnl ?? 0);

  let state = stateOf(acct, rules, balance);
  const rolled = rollDay(state, nowMs, balance);
  state = rolled.state;
  if (rolled.closed) {
    await logEvent({ accountId: acct.id, kind: "prop_day", message: `Lucid day ${rolled.closed.date} closed ${rolled.closed.pnl >= 0 ? "+" : "−"}$${Math.abs(rolled.closed.pnl).toFixed(0)}; EOD peak $${state.peakEodBalance.toFixed(0)}` });
  }
  state.peakIntradayEquity = Math.max(state.peakIntradayEquity, equity);
  let st = status(rules, state, { balance, equity, nowMs });
  lastStatus.set(acct.id, { at: nowMs, status: st, rules: rules.label });
  await db.update(autotradeAccountsTable).set({ lastEquity: equity, lastTickAt: now, ...(opts.observe ? {} : { lastError: null }), dayStartDate: state.tradingDate, dayStartEquity: state.dayStartBalance }).where(eq(autotradeAccountsTable.id, acct.id));

  let positions = (await client.getPositions(accountId)).filter((p) => p.netPos !== 0);
  // After a restart: pick the bot's own open trades back up from the saved state.
  for (const p of positions) {
    const k = `${acct.id}:${p.contractId}`;
    if (tracked.has(k)) continue;
    const saved = (Array.isArray(state.open) ? (state.open as Tracked[]) : []).find((t) => t && t.contractId === p.contractId && Math.sign(p.netPos) === (t.side === "buy" ? 1 : -1));
    if (saved) tracked.set(k, { ...saved });
  }
  await syncDesk(acct, client, positions);
  state = await manageOpen(acct, client, positions, set, state, nowMs);
  if (opts.observe) {
    lastStatus.set(acct.id, { at: nowMs, status: status(rules, state, { balance, equity, nowMs }), rules: rules.label });
    await saveState(acct, state);
    return;
  }

  // Flat-by time, red-folder news (LucidDaily funded), and the day's loss budget.
  const news = usNewsNear(nowMs);
  const newsFlat = rules.newsIsHardBreach && news !== null && news - nowMs <= SAFETY.newsFlatBeforeMin * 60_000 && nowMs - news <= 60_000;
  const flatReason =
    st.window === "flatten" || st.window === "closed"
      ? `Flat by ${st.flatByEt === "16:45" ? "4:40 PM" : "early close"} ET (Lucid closes ${st.flatByEt} ET)`
      : newsFlat
        ? "Flat before high-impact USD news (LucidDaily funded: trading it is a hard breach)"
        : st.stopForDay
          ? st.stopForDay
          : null;
  if (st.stopForDay && !state.stoppedFor) {
    state.stoppedFor = { date: state.tradingDate!, reason: st.stopForDay };
    notifyAdmins({ level: "warning", title: `Prop bot stopped for today: ${acct.label}`, body: st.stopForDay, dedupeKey: `prop-stop:${acct.id}:${state.tradingDate}` });
    await logEvent({ accountId: acct.id, kind: "risk_block", message: `Stopped for the day: ${st.stopForDay}` });
  }
  if (flatReason && positions.length) {
    await flattenProp(acct, client, positions, flatReason);
    positions = [];
  }
  if (st.goalReached && !state.goalReachedAt) {
    state.goalReachedAt = nowMs;
    const msg = rules.phase === "eval" ? `${rules.label} passed: $${st.profit.toFixed(0)} profit. Lucid upgrades it in 5–30 min; set the account's phase to funded.` : `${st.goalLabel} ready on ${rules.label}: $${st.profit.toFixed(0)} this cycle. Request it in Lucid, then tap Payout taken.`;
    notifyAdmins({ level: "info", title: `Prop goal reached: ${acct.label}`, body: msg, email: true, dedupeKey: `prop-goal:${acct.id}:${state.payouts}:${rules.phase}` });
    await logEvent({ accountId: acct.id, kind: "prop_goal", message: msg });
  }
  if (st.inactiveDays !== null && st.inactiveDays >= SAFETY.inactivityWarnDays) {
    notifyAdmins({ level: "warning", title: `Prop account inactive ${st.inactiveDays} days: ${acct.label}`, body: `Lucid deletes accounts with no closed trade in ${rules.inactivityDays} days.`, dedupeKey: `prop-idle:${acct.id}:${st.inactiveDays >= 27 ? "late" : "early"}` });
  }
  st = status(rules, state, { balance, equity, nowMs });
  lastStatus.set(acct.id, { at: nowMs, status: st, rules: rules.label });

  if (!flatReason && !acct.haltedReason) {
    state = await findEntries(acct, client, rules, set, state, st, positions, nowMs, news);
  }
  await saveState(acct, state);
}

function usNewsNear(nowMs: number): number | null {
  const ev = highImpactEvents(nowMs - 10 * 60_000, nowMs + 30 * 60_000).filter((e) => e.impact === "high" && e.scope !== "gbpjpy");
  return ev.length ? ev[0]!.at : null;
}

async function syncDesk(acct: AutotradeAccount, client: TradovateClient, positions: TvPosition[]): Promise<void> {
  try {
    const held: Array<{ symbol: string; dir: "long" | "short" }> = [];
    for (const p of positions) {
      const name = await client.contractName(p.contractId);
      const sym = Object.entries(FUTURES_ROOT).find(([, f]) => name.startsWith(f!.root))?.[0];
      if (sym) held.push({ symbol: sym, dir: p.netPos > 0 ? "long" : "short" });
    }
    syncAccount("prop", acct.id, acct.environment === "live", held);
  } catch {
    /* desk view only */
  }
}

// ── Entries ─────────────────────────────────────────────────────────────────

async function laneOdds(acct: AutotradeAccount, rules: PropRuleSet, state: PropState, st: PropStatus, lane: PropLane, set: ReturnType<typeof settingsOf>, nowMs: number) {
  const key = `${acct.id}:${lane.id}:${state.tradingDate}`;
  const hit = oddsCache.get(key);
  if (hit !== undefined && (hit === null || nowMs - hit.at < 2 * 3_600_000)) return hit;
  const rs = Array.isArray(lane.rs) ? (lane.rs as number[]) : [];
  const fut = FUTURES_ROOT[lane.symbol as CanonSymbol];
  const base = rules.phase === "eval" ? rules.startBalance : state.cycleStartBalance;
  const res =
    rs.length >= 15 && fut
      ? bestRisk(
          {
            rs,
            tradesPerDay: Math.max(0.2, lane.tradesPerDay),
            rules,
            start: { profit: st.balance - base, peakEodProfit: state.peakEodBalance - rules.startBalance, days: state.days.map((d) => d.pnl), mllLocked: state.mllLocked },
            goal: st.goal,
            maxTradesPerDay: set.maxEntriesPerDay,
            dayLossStop: Math.min(st.dll !== null ? SAFETY.dllUse * st.dll : Infinity, (rules.mll.amount - cushionOf(rules)) * 0.5),
            dayProfitStop: st.dayCap !== null ? (st.capIsConsistency ? SAFETY.capUse : 1.5) * st.dayCap : null,
            days: 40,
            paths: 600,
            seed: lane.id.length * 7919 + (state.days.length + 1) * 31,
          },
          // One micro at the lane's typical stop is the least the bot can risk.
          fut.pointValue * fut.tick * 8,
        )
      : null;
  const v = res ? { at: nowMs, ...res } : null;
  oddsCache.set(key, v);
  if (oddsCache.size > 2_000) oddsCache.delete(oddsCache.keys().next().value!);
  return v;
}

async function findEntries(acct: AutotradeAccount, client: TradovateClient, rules: PropRuleSet, set: ReturnType<typeof settingsOf>, state: PropState, st: PropStatus, positions: TvPosition[], nowMs: number, news: number | null): Promise<PropState> {
  const lanes = tradableLanes(await allPropLanes(), rules.phase, set.rrs);
  if (!lanes.length) return state;
  // Best pass odds first.
  const ranked: Array<{ lane: PropLane; odds: { riskUsd: number; odds: Odds } }> = [];
  for (const lane of lanes) {
    const o = await laneOdds(acct, rules, state, st, lane, set, nowMs);
    if (o && o.odds.pass > 0) ranked.push({ lane, odds: o });
  }
  ranked.sort((a, b) => b.odds.odds.pass - a.odds.odds.pass);

  const desk: DeskLeg[] = deskSnapshot()
    .positions.filter((p) => p.accountId !== acct.id)
    .map((p) => ({ market: p.market, dir: p.dir === "long" ? (1 as const) : (-1 as const), who: `${p.bot === "prop" ? "Prop bot" : p.bot} (${p.symbol})` }));
  const open = (): OpenLeg[] =>
    [...tracked.values()]
      .filter((t) => tracked.get(`${acct.id}:${t.contractId}`) === t)
      .map((t) => ({ market: marketOf(t.symbol) ?? t.symbol, dir: t.side === "buy" ? (1 as const) : (-1 as const), riskUsd: Math.max(0, (t.side === "buy" ? t.entry - t.stop : t.stop - t.entry) * t.qty * FUTURES_ROOT[t.symbol]!.pointValue), micros: t.qty }));
  // Positions the bot isn't tracking (opened by hand or before a restart) still count, at the worst case: their full size.
  const untracked = positions.filter((p) => !tracked.has(`${acct.id}:${p.contractId}`));
  if (untracked.length) {
    await logEvent({ accountId: acct.id, kind: "risk_block", message: `${untracked.length} position(s) on this account aren't the bot's: no new entries until they're closed` });
    return state;
  }

  for (const { lane, odds } of ranked) {
    const sym = lane.symbol as CanonSymbol;
    const fut = FUTURES_ROOT[sym]!;
    let sig: Awaited<ReturnType<typeof propLaneIdea>>;
    try {
      sig = await propLaneIdea(lane, nowMs);
    } catch (err) {
      logger.warn(`[prop] ${lane.id}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    if (!sig) continue;
    const { idea, closed, tfMs } = sig;
    const sigKey = `${acct.id}:${lane.id}`;
    if ((lastSignal.get(sigKey) ?? 0) >= idea.barTime) continue;
    lastSignal.set(sigKey, idea.barTime);
    if (nowMs - (idea.barTime + tfMs) > tfMs) continue; // stale
    const base = { accountId: acct.id, strategyId: null, symbol: sym, side: idea.side };
    const contract = contractFor(fut.root);
    if (!contract) continue;
    await logEvent({ ...base, kind: "signal", message: `[prop ${lane.playbook} 1:${lane.rr}] [${contract}] ${idea.reason} · pass odds ${(odds.odds.pass * 100).toFixed(0)}%, bust ${(odds.odds.bust * 100).toFixed(0)}%` });

    // Size: the optimizer's risk, half on probation lanes, trimmed to the budgets.
    const last = lastFuturesPrice(sym)?.price ?? closed.at(-1)!.c;
    const stopPts = Math.max(idea.stopDistance, fut.tick * 4);
    const room = capRoom(st);
    let riskUsd = odds.riskUsd * (lane.stage === "active" ? 1 : 0.5);
    if (set.maxRiskUsd) riskUsd = Math.min(riskUsd, set.maxRiskUsd);
    riskUsd = Math.min(riskUsd, st.lossBudget / 2);
    // A full win shouldn't carry the day far past its profit stop.
    if (room !== null) riskUsd = Math.min(riskUsd, Math.max(room, fut.pointValue * stopPts) / lane.rr * 1.25);
    const openNow = open();
    const freeMicros = st.maxMicros - openNow.reduce((a, o) => a + o.micros, 0);
    const qty = contractsFor(riskUsd, stopPts, fut.pointValue, Math.max(0, freeMicros));
    if (qty < 1) {
      await logEvent({ ...base, kind: "risk_block", message: `1 ${contract} risks $${(stopPts * fut.pointValue).toFixed(0)}, over this trade's $${riskUsd.toFixed(0)} budget (or no contracts left under the ${st.maxMicros}-micro max)` });
      continue;
    }
    const dirN = idea.side === "buy" ? (1 as const) : (-1 as const);
    const cand = { market: marketOf(sym) ?? sym, dir: dirN, riskUsd: qty * stopPts * fut.pointValue, micros: qty, nowMs };
    const v = checkEntry(rules, state, st, cand, { open: openNow, desk, newsAt: news, maxEntriesPerDay: set.maxEntriesPerDay });
    if (!v.ok) {
      await logEvent({ ...base, kind: "risk_block", message: v.reason });
      if (/Stopped|reached|closed|last entry|entries today|spaced|cap|daily target|aren't the bot's/i.test(v.reason)) break; // account-wide: no point trying other lanes
      continue;
    }
    // Same confluence gates as the GenesisFX and Tradovate bots.
    const smaCfg = smaSettings({});
    if (smaCfg.enabled) {
      const g = smaGate(await smaConfluenceFutures(sym, nowMs), idea.side, smaCfg.minScore);
      if (!g.ok) {
        await logEvent({ ...base, kind: "risk_block", message: g.reason });
        continue;
      }
    }
    const vol = volumeConfluence(closed, idea.side);
    const vb = volumeBlocks(vol);
    if (vb) {
      await logEvent({ ...base, kind: "risk_block", message: vb });
      continue;
    }
    const snap = latestContext();
    if (snap) {
      const inputs = inputsAt(snap, nowMs);
      const hard = intermarketVeto(sym, idea.side, inputs.intermarket);
      if (hard) {
        await logEvent({ ...base, kind: "risk_block", message: hard });
        continue;
      }
      const cv = contextVerdict(symbolView(sym, inputs), idea.side, blackoutAt(nowMs, snap.events, sym));
      if (!cv.ok) {
        await logEvent({ ...base, kind: "risk_block", message: cv.reason });
        continue;
      }
    }

    const strategyStop = toTick(last - dirN * stopPts, fut.tick);
    const target = toTick(last + dirN * stopPts * lane.rr, fut.tick);
    const parked = toTick(parkedTarget(idea.side, last, stopPts, target), fut.tick);
    // after_hold: a wider safety stop during the hold, still inside this trade's share of the loss budget.
    const safetyPts = set.stopMode === "after_hold" ? Math.min(2 * stopPts, Math.max(stopPts, st.lossBudget / 2 / (qty * fut.pointValue))) : stopPts;
    const firstStop = toTick(last - dirN * safetyPts, fut.tick);
    try {
      const r = await client.placeBracket({ accountId: Number(acct.brokerAccountId), accountSpec: acct.brokerAccNum, contract, side: idea.side, qty, stop: firstStop, target: parked });
      const contractId = await client.contractId(contract);
      tracked.set(`${acct.id}:${contractId}`, {
        laneId: lane.id,
        rr: lane.rr,
        symbol: sym,
        contract,
        contractId,
        side: idea.side,
        qty,
        entry: last,
        riskPts: stopPts,
        riskUsd: qty * stopPts * fut.pointValue,
        initialStop: firstStop,
        stop: firstStop,
        strategyStop,
        target,
        targetSet: false,
        best: last,
        openedAt: nowMs,
        holdUntil: nowMs + set.minHoldSec * 1000,
        why: `${lane.playbook} 1:${lane.rr}: ${idea.reason}`,
      });
      state = { ...state, entries: [...state.entries, nowMs] };
      await logEvent({
        ...base,
        kind: "order_placed",
        lots: qty,
        entryPrice: last,
        stopLoss: firstStop,
        takeProfit: target,
        brokerOrderId: r.orderId !== null ? String(r.orderId) : null,
        message:
          `[prop ${rules.label}] ` +
          orderPreview({ side: idea.side, qty, contract, entry: last, stop: firstStop, strategyStop, target, rr: lane.rr, holdSec: set.minHoldSec, riskUsd: qty * safetyPts * fut.pointValue }) +
          ` · ${lane.playbook}, pass odds ${(odds.odds.pass * 100).toFixed(0)}% · loss budget left $${st.lossBudget.toFixed(0)}; ${vol.note}`,
        payload: { order: r.raw, odds: odds.odds } as any,
      });
      return state; // one entry per tick
    } catch (err) {
      await logEvent({ ...base, kind: "order_failed", lots: qty, entryPrice: last, stopLoss: firstStop, takeProfit: target, message: err instanceof Error ? err.message : String(err) });
    }
  }
  return state;
}

// ── Managing open trades ────────────────────────────────────────────────────

async function manageOpen(acct: AutotradeAccount, client: TradovateClient, positions: TvPosition[], set: ReturnType<typeof settingsOf>, state: PropState, nowMs: number): Promise<PropState> {
  const accountId = Number(acct.brokerAccountId);
  const open = new Set(positions.map((p) => `${acct.id}:${p.contractId}`));
  for (const [k, t] of tracked) {
    if (!k.startsWith(`${acct.id}:`)) continue;
    const f = FUTURES_ROOT[t.symbol]!;
    const px = lastFuturesPrice(t.symbol)?.price ?? null;
    if (!open.has(k)) {
      tracked.delete(k);
      // Actual fills when Tradovate has them; otherwise estimate from the last price.
      let rt: ReturnType<typeof roundTrip> = null;
      try {
        rt = roundTrip(await client.fillsSince(accountId, t.contractId, t.openedAt - 120_000), t.side);
      } catch {
        rt = null;
      }
      const entry = rt?.entry ?? t.entry;
      const exit = rt?.exit ?? px ?? t.stop;
      const dir = t.side === "buy" ? 1 : -1;
      const pnl = (exit - entry) * dir * t.qty * f.pointValue;
      const sec = Math.round(((rt?.closedAt ?? nowMs) - (rt?.openedAt ?? t.openedAt)) / 1000);
      const reason = t.targetSet && Math.abs(exit - t.target) <= f.tick * 4 ? "target" : t.stop !== t.initialStop ? "trail" : "stop";
      state = { ...state, holds: [...state.holds, { sec, pnl, at: nowMs }].slice(-300), lastClosedAt: nowMs };
      try {
        await db.insert(autotradeTradesTable).values({
          id: randomUUID(),
          accountId: acct.id,
          strategyId: null,
          positionId: String(t.contractId),
          symbol: t.symbol,
          side: t.side,
          lots: t.qty,
          entryPrice: entry,
          stopLoss: t.strategyStop,
          takeProfit: t.target,
          exitPrice: exit,
          risk: t.riskUsd,
          pnl,
          currency: "USD",
          exitReason: reason,
          estimated: !rt,
          why: `[prop ${t.contract}] ${t.why}`,
          openedAt: new Date(rt?.openedAt ?? t.openedAt),
          closedAt: new Date(rt?.closedAt ?? nowMs),
        } as any);
      } catch (err) {
        logger.warn(`[prop] journal: ${err instanceof Error ? err.message : String(err)}`);
      }
      await logEvent({ accountId: acct.id, symbol: t.symbol, side: t.side, kind: "position_closed", message: `${t.contract} closed (${reason}) ${rt ? "" : "~"}${exit.toFixed(2)} after ${rt ? "" : "~"}${sec}s, ${pnl >= 0 ? "+" : "−"}$${Math.abs(pnl).toFixed(2)}${rt ? " (broker fills)" : " (estimated from the last price)"}` });
      continue;
    }
    if (!t.filled) {
      const pos = positions.find((p) => p.contractId === t.contractId);
      if (pos?.netPrice) {
        t.entry = pos.netPrice;
        t.best = t.side === "buy" ? Math.max(t.best, t.entry) : Math.min(t.best, t.entry);
        t.filled = true;
      }
    }
    state = await endHold(acct, client, t, state, nowMs);
    if (px === null) continue;
    t.best = t.side === "buy" ? Math.max(t.best, px) : Math.min(t.best, px);
    // Trail from the first profit, measured on the strategy stop (1R); break-even once 20% of the way to the
    // target (owner's rule for every bot). During the hold, never into profit (break-even is allowed).
    const inHold = nowMs < t.holdUntil;
    const trail = trailStop(t.side, t.entry, t.riskPts, t.best, t.stop);
    const be = breakEvenStop(t.side, t.entry, Math.abs(t.target - t.entry), t.best, t.stop, inHold ? 0 : f.tick);
    const dirT = t.side === "buy" ? 1 : -1;
    let next = trail === null ? be : be === null ? trail : dirT * (be - trail) > 0 ? be : trail;
    if (next === null) continue;
    if (inHold) next = holdSafeStop(t.side, t.entry, next);
    const ns = toTick(next, f.tick);
    if ((t.side === "buy" ? ns <= t.stop : ns >= t.stop) || !canAct(state, nowMs)) continue;
    try {
      const w = await client.workingStop(accountId, t.contractId);
      if (!w) continue;
      await client.moveStop(w.id, w.qty, ns);
      state = noteAction(state, nowMs);
      const toBe = be !== null && ns === toTick(be, f.tick);
      t.stop = ns;
      await logEvent({ accountId: acct.id, symbol: t.symbol, side: t.side, kind: "trail", message: `${t.contract} stop ${toBe ? "to break-even" : "trailed to"} ${ns}${toBe ? " (20% of the way to target)" : ""}` });
    } catch (err) {
      logger.warn(`[prop] trail ${t.contract}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return state;
}

/** When the hold ends: move the parked target to the real one; after_hold mode: tighten to the strategy stop. */
async function endHold(acct: AutotradeAccount, client: TradovateClient, t: Tracked, state: PropState, nowMs: number): Promise<PropState> {
  if (nowMs < t.holdUntil || t.targetSet) return state;
  const accountId = Number(acct.brokerAccountId);
  const px = lastFuturesPrice(t.symbol)?.price ?? null;
  const dir = t.side === "buy" ? 1 : -1;
  try {
    if (px !== null && dir * (px - t.target) >= 0) {
      // Already past the target: take it at market.
      await client.closePosition(accountId, t.contractId);
      t.targetSet = true;
      await logEvent({ accountId: acct.id, symbol: t.symbol, side: t.side, kind: "prop_hold", message: `${t.contract}: hold done, already past the 1:${t.rr} target; closed at market` });
      return noteAction(state, nowMs);
    }
    const lim = await client.workingTarget(accountId, t.contractId);
    if (lim) await client.moveTarget(lim.id, lim.qty, t.target);
    if (t.stop !== t.strategyStop && dir * (t.strategyStop - t.stop) > 0) {
      if (px !== null && dir * (px - t.strategyStop) <= 0) {
        await client.closePosition(accountId, t.contractId);
        await logEvent({ accountId: acct.id, symbol: t.symbol, side: t.side, kind: "prop_hold", message: `${t.contract}: hold done below the strategy stop; closed at market` });
      } else {
        const w = await client.workingStop(accountId, t.contractId);
        if (w) await client.moveStop(w.id, w.qty, t.strategyStop);
        t.stop = t.strategyStop;
      }
    }
    t.targetSet = true;
    await logEvent({ accountId: acct.id, symbol: t.symbol, side: t.side, kind: "prop_hold", message: `${t.contract}: ${Math.round((nowMs - t.openedAt) / 1000)}s hold done; target set to ${t.target} (1:${t.rr})` });
  } catch (err) {
    logger.warn(`[prop] end hold ${t.contract}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return noteAction(state, nowMs);
}

async function flattenProp(acct: AutotradeAccount, client: TradovateClient, positions: TvPosition[], reason: string): Promise<void> {
  const accountId = Number(acct.brokerAccountId);
  for (const p of positions) {
    try {
      await client.closePosition(accountId, p.contractId);
    } catch (err) {
      await logEvent({ accountId: acct.id, kind: "error", message: `close failed on contract ${p.contractId}: ${err instanceof Error ? err.message : String(err)}` });
    }
  }
  await logEvent({ accountId: acct.id, kind: "flatten", message: `${reason}: closed ${positions.length} position(s)` });
}

// ── Fast loop: holds end on time ────────────────────────────────────────────

let fast: NodeJS.Timeout | null = null;
let fastBusy = false;
function startFastLoop(): void {
  if (fast) return;
  fast = setInterval(() => {
    if (fastBusy || !tracked.size) return;
    fastBusy = true;
    void (async () => {
      const nowMs = Date.now();
      for (const [k, t] of tracked) {
        if (t.targetSet || nowMs < t.holdUntil) continue;
        const acct = accounts.get(k.split(":")[0]!);
        if (!acct) continue;
        const state = (acct.propState as PropState | null) ?? null;
        if (!state) continue;
        acct.propState = (await endHold(acct, tradovateClientFor(acct), t, state, nowMs)) as any;
      }
    })()
      .catch((err) => logger.warn(`[prop] fast loop: ${err instanceof Error ? err.message : String(err)}`))
      .finally(() => {
        fastBusy = false;
      });
  }, 5_000);
  fast.unref?.();
}
