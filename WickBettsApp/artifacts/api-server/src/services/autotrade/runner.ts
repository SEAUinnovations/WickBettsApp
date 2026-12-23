// Admin-only auto-trader runner (docs/adr/0012-admin-autotrade.md).
//
// Every TICK_MS it first runs the market side (context agents, AI analyst,
// sector scan) on their own schedules, with or without a connected account.
// Then it walks each enabled account:
//   1. reads equity and open positions from TradeLocker
//   2. rolls the day's starting equity at 00:00 UTC
//   3. if the daily loss limit is hit → halts the account and closes everything
//   4. otherwise, for each enabled strategy, checks the last CLOSED bar for a
//      signal, runs it through the risk manager, sizes it, and sends one
//      market order with an absolute stop loss and take profit attached
// Every decision is written to autotrade_events.
//
// Kill switches, checked on every tick:
//   AUTOTRADE_ENABLED=false     server-wide stop for all trading (agents keep running)
//   AUTOTRADE_ALLOW_LIVE=true   required for live accounts
//   account.enabled             per-account on/off in the admin screen ("Pause all" turns every one off)
//   account.haltedReason        set by the daily loss limit or "Stop & flatten"

import { entryChecks } from "./entryChecks.js";
import { needsHuman, requestApproval, staleReason, waitFor } from "./tradeApprovals.js";
import "./approvalNotifier.js";
import { approvalChart } from "./approvalChart.js";
import { accountDayStart, accountTradingEquity, clearResetHalts } from "../capital.js";
import { accountFunds, applyMarginCap, blownReason, creditChanged, DEFAULT_LEVERAGE, isCreditHalt, marginCapLots, openPnlOf, stateHasOpenPnl } from "./accountFunds.js";
import { alpacaStreamStatus, startAlpacaStream } from "../alpaca/stream.js";
import { foldUnmatchedIntoFlows, insertUnmatched, netFlowsSince, rebaseForCashFlow, trackCashFlows } from "./cashFlows.js";
import { brokerLevels, closedPositions, contractMismatch, fillPnl, fillsForPosition, type HistoryOrder } from "./fills.js";
import { normalSpread, recordSpread, wideSpreadCheck } from "./spreadWatch.js";
import { scalpSpreadCheck } from "./scalp.js";
import { onBreakout, setLive, type Breakout } from "./livePrices.js";
import { startOandaStream } from "./oandaStream.js";
import { deskCheck, dirOf, report, syncAccount } from "../deskBus.js";
import { confluenceGate, mixGate, volumeTags, type MixStat, type Tags } from "./confluence.js";
import { candleTag } from "./candles.js";
import { RISK_PROFILES, STARTER, floorRisk, profileOf, laneQualifies, type GateStats } from "./riskProfile.js";
import { customSettings, type CustomSettings } from "./autoRisk.js";
import { AUTO_LIMITS, edgeSizing, marketMinCheck, autoOn, autoRiskPlan, costedStop, drawdownHaltLiftable, sessionStartWithFlows, lossesInARow, nextPeak, riskStateOf, spreadCheck, type AutoRiskPlan } from "./autoRisk.js";
import { randomUUID } from "node:crypto";
import { and, desc, eq, gte, inArray, lte, sql } from "drizzle-orm";
import {
  db,
  autotradeAccountsTable,
  autotradeStrategiesTable,
  autotradeEventsTable,
  autotradeTradesTable,
  type AutotradeAccount,
  type AutotradeStrategy,
  type AutotradeTrade,
} from "../../lib/db.js";
import { logger } from "../../lib/logger.js";
import { tradeLockerStreamStatus } from "./streams.js";
import { isBackup, oandaStatus } from "./oanda.js";
import { goalMultiplier, updateGoal } from "./goalsRunner.js";
import { RISK_LIMITS, fxWeekOpen } from "./risk.js";
import { volumeConfluence } from "./volume.js";
import { flattenTradovate, tickTradovateAccount } from "./tradovateRunner.js";
import { isProp, tickPropAccount } from "./propfirm/runner.js";
import { followingGroup } from "./copy/groups.js";
import { copyTradeLockerEntry, mirrorTradeLockerClose, settleFollowerLinks } from "./copy/tradelocker.js";
import { databentoStatus } from "./databento.js";

/** TradeLocker (GenesisFX) vs Tradovate accounts share the table. */
export const isTradovate = (a: Pick<AutotradeAccount, "provider">) => a.provider === "tradovate";
import { recordSessionLevels } from "./sessionStore.js";
import { SPRINT, nyDayStart, sprintDayBlock, sprintOn, sprintStateOf, sprintStep } from "./sprint.js";
import { nyClock } from "./sessions.js";
import { SMALL_ACCOUNT, SMALL_TRAIL, blockKey, inDrought, smallActive, smallLots, smallSettingsOf, topBlocks } from "./smallAccount.js";
import { LOSS_LIMIT_HALT, lossHaltExpired, OFF_SESSION_MIN_WINRATE, SESSION_LABEL, activeSession, lossPeriodKey, lossPeriodLabel, sessionWindowStart, type SessionName } from "./sessions.js";
import { notifyAdmins } from "../../utils/adminAlerts.js";
import { asBasis, handBasis, strategyBasis, unmatchedBasis, type TradeBasis } from "../tradeBasis.js";
import { accountTradesInMode, getBotMode } from "../botMode.js";
import { alertFor } from "./alerts.js";
import { profileBarsNewest, profileSeries, registerProfileBars, withProfileSymbol } from "./rangeProfile.js";
import { noteChart, noteEvent, noteHigherCharts, noteScan, type ChartTf } from "./decisionBoard.js";
import { handLimitStatus, handLockoutFor, handLockoutLimit, handSeeded, noteHandTrade, positionOpenMs, seedHandTrades } from "./handLimit.js";
import { decryptSecret, encryptSecret } from "../../lib/secretBox.js";
import { TradeLockerClient, type TlEnvironment, type TlInstrument, type TlPosition, type TlSession } from "./tradelocker.js";
import { atr, closedBars, srZones, swingPivots, timeframeMs, type Bar, type Side } from "./strategy.js";
import { detectThesis } from "./patterns.js";
import { evaluateOrbRetest } from "./orb.js";
import { ENGULF_TRAIL, emergencyStop, engulfTrailStop, stopBreached, trailStop } from "./trailing.js";
import { edgeEngage, edgeScore, edgeTags, learnedWeights } from "./setupScore.js";
import { againstText, patternInputFor, startVisionAgent } from "./vision/visionAgent.js";
import { liveTrendGate } from "./htfTrendLive.js";
import { eventKey, forgetOwner, handModeFromEnv, handTradeAction, HAND_STOP_GRACE_MS, knownOwner, matchBotOrder, positionOwner, rememberOwner, type Owner } from "./ownership.js";
import { mtfEntry, orbParams } from "./pipeline.js";
import { SMA_TFS, SMA_TF_MS, maConfluence, maSeries, maStateAt, smaGate, smaSettings } from "./sma.js";

import { blackoutAt, contextVerdict, intermarketVeto, symbolView, type SymbolView } from "./context.js";
import {
  currentAnalystReport,
  ensureFreshContext,
  inputsAt,
  latestContext,
  maybeRunAnalyst,
  type BrokerSource,
  type ContextSnapshot,
} from "./contextAgents.js";
import type { PlanContext, TradePlan } from "./tradePlan.js";
import { canonicalSymbol, trades247, type CanonSymbol } from "./symbols.js";
import { maybeRunPipeline, regradeSoon } from "./pipelineRunner.js";
import { effectiveRiskPct, evaluatorFor, resolveInstrument } from "./execution.js";
import {
  bracketPrices,
  checkEntry,
  dailyDrawdownPct,
  dailyLossBreached,
  sizePosition,
  utcDate,
  type RiskRules,
} from "./risk.js";

const TICK_MS = 60_000;
const propObservedAt = new Map<string, number>();

/**
 * Server-wide kill switch. On by default: trading is controlled per account
 * from the app (Turn bot on/off, Pause all). Set AUTOTRADE_ENABLED=false in
 * Railway to stop all trading regardless of what the app says.
 */
export function autotradeEnabled(): boolean {
  return process.env.AUTOTRADE_ENABLED !== "false";
}

export function liveTradingAllowed(): boolean {
  return process.env.AUTOTRADE_ALLOW_LIVE === "true";
}

// ── Clients ──────────────────────────────────────────────────────────────────

const clients = new Map<string, { key: string; client: TradeLockerClient }>();

/** One client per TradeLocker login: every account on that login shares its session and rate budget. */
export function loginKeyOf(acct: Pick<AutotradeAccount, "environment" | "server" | "email">): string {
  return `${acct.environment}|${acct.server.toLowerCase()}|${acct.email.toLowerCase()}`;
}

/** Cached per login; rebuilt if the saved password changes. */
/**
 * Memory watch (Dec 14: the server ran out of memory). Every 2 minutes: process memory
 * and the TradeLocker GET caches; a warning when the heap passes 2 GB.
 */
let memWatch: ReturnType<typeof setInterval> | null = null;
export function startMemoryWatch(): void {
  if (memWatch) return;
  memWatch = setInterval(() => {
    const m = process.memoryUsage();
    const mb = (n: number) => Math.round(n / 1_048_576);
    let entries = 0;
    let chars = 0;
    for (const { client } of clients.values()) {
      const c = client.cacheStats();
      entries += c.entries;
      chars += c.approxChars;
    }
    const line = `[memory] rss ${mb(m.rss)} MB, heap ${mb(m.heapUsed)}/${mb(m.heapTotal)} MB, external ${mb(m.external)} MB, buffers ${mb(m.arrayBuffers)} MB; TradeLocker caches ${entries} entries ≈ ${Math.round(chars / 1_048_576)} MB of JSON across ${clients.size} clients`;
    if (m.heapUsed > 2 * 1024 ** 3) logger.warn(line);
    else logger.info(line);
  }, 120_000);
  memWatch.unref?.();
}

export function clientFor(acct: AutotradeAccount): TradeLockerClient {
  if (isTradovate(acct)) throw new Error(`${acct.label} is a Tradovate account (use tradovateClientFor)`);
  const login = loginKeyOf(acct);
  const key = `${login}|${acct.passwordCiphertext}`;
  const hit = clients.get(login);
  if (hit && hit.key === key) return hit.client;
  const client = new TradeLockerClient({
    environment: acct.environment as TlEnvironment,
    server: acct.server,
    email: acct.email,
    password: decryptSecret(acct.passwordCiphertext),
  });
  // Reuse the session from before a restart; save new tokens (encrypted) on every account of this login.
  let saved: TlSession | null = null;
  try {
    saved = acct.sessionCiphertext ? (JSON.parse(decryptSecret(acct.sessionCiphertext)) as TlSession) : null;
  } catch {
    saved = null;
  }
  client.useSession(saved, (s) => {
    void db
      .update(autotradeAccountsTable)
      .set({ sessionCiphertext: encryptSecret(JSON.stringify(s)) })
      .where(and(eq(autotradeAccountsTable.provider, "tradelocker"), eq(autotradeAccountsTable.environment, acct.environment), sql`lower(${autotradeAccountsTable.server}) = ${acct.server.toLowerCase()}`, sql`lower(${autotradeAccountsTable.email}) = ${acct.email.toLowerCase()}`))
      .catch(() => undefined);
  });
  clients.set(login, { key, client });
  client.enableStream();
  return client;
}

/** Drops the cached client of this account's login (after a reconnect or a delete). */
export function forgetClient(accountId: string, acct?: Pick<AutotradeAccount, "environment" | "server" | "email">): void {
  if (acct) clients.delete(loginKeyOf(acct));
  else clients.delete(accountId);
}

// ── Events ───────────────────────────────────────────────────────────────────

type EventInput = Omit<typeof autotradeEventsTable.$inferInsert, "id" | "createdAt"> & { accountId: string; kind: string; message: string };

export async function logEvent(e: EventInput, plan?: TradePlan | null): Promise<void> {
  // Mirror to the server log so trading activity is visible in Railway.
  logger.info(`[autotrade] ${e.kind}${e.symbol ? ` ${e.symbol}` : ""}: ${e.message}`);
  // Why no trades: tally each account's block reasons this session (small account mode, status line).
  if (e.kind === "risk_block") noteBlock(e.accountId, e.message);
  // The live decision board: how far this lane got on its pass.
  noteEvent({ strategyId: (e as { strategyId?: string | null }).strategyId ?? null, kind: e.kind, side: (e as { side?: string | null }).side ?? null, message: e.message });
  try {
    await db.insert(autotradeEventsTable).values({ id: randomUUID(), ...e });
  } catch (err) {
    logger.error({ err, event: e }, "[autotrade] failed to write event");
  }
  // Alert admins for the events that matter (see alerts.ts). Never blocks trading.
  try {
    const [acct] = await db
      .select({ id: autotradeAccountsTable.id, label: autotradeAccountsTable.label, environment: autotradeAccountsTable.environment, provider: autotradeAccountsTable.provider, propFirm: autotradeAccountsTable.propFirm })
      .from(autotradeAccountsTable)
      .where(eq(autotradeAccountsTable.id, e.accountId));
    // Tell the other bots (desk bus): signals, orders and closes.
    const deskKind = e.kind === "signal" ? "signal" : e.kind === "order_placed" ? "order" : e.kind === "position_closed" ? "close" : null;
    if (acct && deskKind && e.symbol) {
      report({
        bot: acct.propFirm ? "prop" : acct.provider === "tradovate" ? "tradovate" : "genesisfx",
        accountId: acct.id,
        live: acct.environment === "live",
        kind: deskKind,
        symbol: e.symbol,
        dir: dirOf(e.side),
        entry: e.entryPrice ?? null,
        stop: e.stopLoss ?? null,
        target: e.takeProfit ?? null,
        reason: e.message.slice(0, 200),
      });
    }
    const alert = acct ? alertFor({ ...e, plan }, acct) : null;
    if (alert) notifyAdmins(alert);
  } catch (err) {
    logger.warn({ err }, "[autotrade] alert lookup failed");
  }
}

// ── Health monitoring ─────────────────────────────────────────────────────────

/** First time each account's ticks started failing (cleared on success). */
const failingSince = new Map<string, number>();

function trackTickHealth(acct: AutotradeAccount, ok: boolean, message?: string) {
  if (ok) {
    if (failingSince.has(acct.id)) {
      failingSince.delete(acct.id);
      notifyAdmins({ accountId: acct.id, level: "info", title: "Auto-trader recovered", body: `${acct.label}: trading normally again.`, dedupeKey: `recovered:${acct.id}` });
    }
    return;
  }
  const since = failingSince.get(acct.id) ?? Date.now();
  failingSince.set(acct.id, since);
  if (Date.now() - since >= 15 * 60_000) {
    notifyAdmins({
      accountId: acct.id,
      level: "critical",
      title: "Auto-trader can't trade",
      body: `${acct.label}${acct.environment === "live" ? " (LIVE)" : ""} has been failing for ${Math.round((Date.now() - since) / 60_000)} min: ${message ?? "unknown error"}. Open positions still have their broker-side stop and target.`,
      dedupeKey: `stuck:${acct.id}`,
    });
  }
}

/** Alerts when market-data agents the bot relies on are down or stale. */
function checkDataHealth() {
  const snap = latestContext();
  if (!snap) return;
  // During the US session (weekdays 14:00–21:00 UTC) VIX/dollar/yield bars
  // should be under 2 hours old; older means Yahoo is serving cached data.
  const now = new Date();
  const usSession = now.getUTCDay() >= 1 && now.getUTCDay() <= 5 && now.getUTCHours() >= 14 && now.getUTCHours() < 21;
  const last = snap.intermarket?.lastBarAt ?? null;
  if (usSession && last && Date.now() - last > 2 * 3_600_000) {
    notifyAdmins({
      level: "warning",
      title: "Market data is stale: VIX / dollar / yields",
      body: `Newest bar is ${Math.round((Date.now() - last) / 60_000)} min old. The real-time source (OANDA) may be failing; the bot is using the last good data. Check that OANDA_API_TOKEN is valid.`,
      dedupeKey: "data:stale-intermarket",
    });
  }
  for (const a of snap.agents) {
    if ((a.name === "index" || a.name === "intermarket") && a.status !== "ok") {
      notifyAdmins({
        level: "warning",
        title: `Market data unavailable: ${a.name === "index" ? "index prices" : "VIX / dollar / yields"}`,
        body: `${a.detail}. Trades still run, but without this agent's input.`,
        dedupeKey: `data:${a.name}`,
      });
    }
  }
}

/**
 * The auto risk plan for this pass (autoRisk.ts), or null when the engine is off.
 * Tracks the peak cash and keeps the latest plan on the account for the app.
 */
async function autoPlanFor(acct: AutotradeAccount, cash: number, rules: RiskRules, closedCash: number | null = null): Promise<AutoRiskPlan | null> {
  // Fresh from the database: clearing a halt (a new peak) while this pass ran must not be overwritten by its old copy.
  const [row] = (await db
    .select({ riskState: autotradeAccountsTable.riskState, haltedReason: autotradeAccountsTable.haltedReason })
    .from(autotradeAccountsTable)
    .where(eq(autotradeAccountsTable.id, acct.id))
    .limit(1)) as Array<{ riskState: unknown; haltedReason: string | null }>;
  if (row) {
    (acct as { riskState?: unknown }).riskState = row.riskState;
    acct.haltedReason = row.haltedReason;
  }
  const st = riskStateOf((acct as { riskState?: unknown }).riskState);
  if (!autoOn(st) || !(cash > 0)) return null;
  // The peak and the drawdown follow the closed cash, not open P&L: a run of open hand trades
  // swinging up and back no longer sets a peak the account never banked, or halts it.
  const ddCash = closedCash !== null && closedCash > 0 ? closedCash : cash;
  const recent = await db
    .select({ pnl: autotradeTradesTable.pnl })
    .from(autotradeTradesTable)
    // Unmatched cash lines aren't trades: they don't count toward a losing streak.
    .where(and(eq(autotradeTradesTable.accountId, acct.id), sql`${autotradeTradesTable.side} <> 'adjust'`))
    .orderBy(desc(autotradeTradesTable.closedAt))
    .limit(10);
  const peak = nextPeak(st.peakCash, ddCash);
  // Settings you changed from the profile's defaults are used as set (autoRisk.ts customSettings).
  const custom = accountCustom(acct);
  const plan = autoRiskPlan({
    cash,
    ddCash,
    peakCash: peak,
    lossesInARow: lossesInARow(recent.map((r: { pnl: number | null }) => r.pnl).reverse()),
    settingPct: floorRisk(effectiveRiskPct(acct, null, cash), (acct as { riskProfile?: string }).riskProfile, RISK_LIMITS.maxRiskPerTradePct, custom.riskPct),
    settingSessionLossPct: rules.maxDailyLossPct,
    settingMaxOpen: rules.maxOpenPositions,
    mode: profileOf((acct as { riskProfile?: string }).riskProfile) === "aggressive" ? "aggressive" : "standard",
    custom,
  });
  const last = { riskPct: plan.riskPct, tierRiskPct: plan.tierRiskPct, maxOpen: plan.maxOpen, sessionLossPct: plan.sessionLossPct, drawdownPct: plan.drawdownPct, lossesInARow: plan.lossesInARow, cash, note: plan.note, block: plan.block };
  const next = { ...st, peakCash: peak, peakAt: peak !== st.peakCash ? new Date().toISOString() : st.peakAt, last };
  await db.update(autotradeAccountsTable).set({ riskState: next } as any).where(eq(autotradeAccountsTable.id, acct.id));
  (acct as { riskState?: unknown }).riskState = next;
  return plan;
}

/** The account's settings that differ from its risk profile's defaults. */
function accountCustom(acct: AutotradeAccount): CustomSettings {
  return customSettings(acct as AutotradeAccount & { riskPerTradeAmount?: number | null }, RISK_PROFILES[profileOf((acct as { riskProfile?: string }).riskProfile)]);
}

export function rulesOf(a: AutotradeAccount): RiskRules {
  return {
    riskPerTradePct: a.riskPerTradePct,
    maxDailyLossPct: a.maxDailyLossPct,
    maxOpenPositions: a.maxOpenPositions,
    maxTradesPerDay: a.maxTradesPerDay,
    maxLotsPerOrder: a.maxLotsPerOrder,
    sessionStartUtc: a.sessionStartUtc,
    sessionEndUtc: a.sessionEndUtc,
  };
}

// ── Flatten / halt ───────────────────────────────────────────────────────────

/**
 * Halts the account and closes its positions. scope "all" (cash gone, or the
 * admin's "Stop & flatten") closes everything; "bot" (the session loss limit)
 * closes only the bot's own positions and leaves trades opened by hand open.
 */
export async function haltAndFlatten(acct: AutotradeAccount, reason: string, opts: { scope?: "all" | "bot" } = {}): Promise<void> {
  if (isTradovate(acct)) return flattenTradovate(acct, reason);
  await db
    .update(autotradeAccountsTable)
    .set({ haltedReason: reason, haltedAt: new Date(), updatedAt: new Date() })
    .where(eq(autotradeAccountsTable.id, acct.id));
  await logEvent({ accountId: acct.id, kind: "halt", message: reason });
  if (opts.scope === "bot") return flattenBotPositions(acct);
  try {
    const res = await clientFor(acct).closeAllPositions(acct.brokerAccountId, acct.brokerAccNum);
    await logEvent({ accountId: acct.id, kind: "flatten", message: "Closed all positions", payload: res as any });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await logEvent({
      accountId: acct.id,
      kind: "error",
      message: `Close-all FAILED, check the account in TradeLocker now: ${message}`,
    });
    throw err;
  }
}

/** Closes the bot's own positions one by one; trades opened by hand (or not yet identified) stay open. */
async function flattenBotPositions(acct: AutotradeAccount): Promise<void> {
  const client = clientFor(acct);
  const positions = await client.getPositions(acct.brokerAccountId, acct.brokerAccNum, { fresh: true });
  const events = await botOrderEvents(acct.id);
  const owners = await ownersFor(acct, client, positions, events);
  const closed: string[] = [];
  const failed: string[] = [];
  const kept: string[] = [];
  for (const p of positions) {
    const tracked = trailState.get(`${acct.id}:${p.id}`);
    const owner = tracked ? (tracked.hand ? "hand" : "bot") : (owners.get(p.id)?.owner ?? "unknown");
    const label = `${/sell|short/i.test(p.side) ? "short" : "long"} ${p.qty} @ ${p.avgPrice}`;
    if (owner !== "bot") {
      kept.push(label);
      continue;
    }
    try {
      await client.closePosition(acct.brokerAccNum, p.id);
      closed.push(label);
    } catch (err) {
      if (alreadyClosed(err)) continue;
      failed.push(`${label} (${err instanceof Error ? err.message : String(err)})`);
    }
  }
  await logEvent({
    accountId: acct.id,
    kind: "flatten",
    message: `Closed the bot's positions (${closed.length})${kept.length ? `; left ${kept.length} opened by hand: ${kept.join(", ")}` : ""}`,
  });
  if (failed.length) {
    await logEvent({ accountId: acct.id, kind: "error", message: `Close FAILED for ${failed.join("; ")}: check the account in TradeLocker now` });
  }
}

/** Current coordinator bias for a CFD symbol, if the snapshot is under an hour old. */
export function contextBiasLookup(sym: CanonSymbol): number | null {
  const snap = latestContext();
  if (!snap || Date.now() - snap.at > 60 * 60_000) return null;
  return snap.symbols[sym]?.bias ?? null;
}

// ── Tick ─────────────────────────────────────────────────────────────────────

let running = false;

/** Last time each automatic job ran, for the admin screen. */
export const agentSchedule = {
  lastMarketTickAt: null as number | null,
  lastMarketError: null as string | null,
};

/**
 * The market side runs every minute no matter what: context agents (indexes,
 * VIX, dollar, rates, relationships, news, calendar) refresh every few
 * minutes, the AI analyst on its daily/hourly schedule, the sector scan every
 * 2 hours in US hours. Prices come from a connected account when there is
 * one, otherwise Yahoo. Trading then runs on each account that's turned on.
 */
export async function runAutotradeTick(now = new Date()): Promise<void> {
  if (running) return;
  running = true;
  if (startupRepairs) await Promise.race([startupRepairs, new Promise((r) => setTimeout(r, 60_000))]);
  // Let a fast position pass finish first so two passes never move the same stop.
  for (let i = 0; i < 25 && fastRunning; i++) await new Promise((r) => setTimeout(r, 200));
  try {
    const all = await db.select().from(autotradeAccountsTable).orderBy(autotradeAccountsTable.createdAt);
    const enabled = all.filter((a: AutotradeAccount) => a.enabled);
    // Context prices come from a TradeLocker account (Tradovate has no CFD prices).
    const tl = all.filter((a: AutotradeAccount) => !isTradovate(a));
    const priceAcct = tl.find((a: AutotradeAccount) => a.enabled) ?? tl[0] ?? null;
    const src: BrokerSource | null = priceAcct ? { client: clientFor(priceAcct), acct: priceAcct } : null;

    // Outside the New York and Asia sessions the agents and AI analyst rest
    // (inference and paid data calls); the last snapshot stays in use.
    const session = activeSession(now);
    if (session) {
      try {
        await ensureFreshContext(src);
        agentSchedule.lastMarketError = null;
      } catch (err) {
        agentSchedule.lastMarketError = err instanceof Error ? err.message : String(err);
        logger.warn({ err: agentSchedule.lastMarketError }, "[autotrade] context agents failed");
      }
      await maybeRunAnalyst(src).catch(() => undefined);
    }
    agentSchedule.lastMarketTickAt = Date.now();
    checkDataHealth();

    // Strategy pipeline: re-grade one due account per tick (in the background).
    await maybeRunPipeline(all.filter((a: AutotradeAccount) => !isTradovate(a))).catch((err) => logger.warn(`[autotrade] pipeline: ${err instanceof Error ? err.message : String(err)}`));

    if (!autotradeEnabled()) return;
    // Per-bot DEMO ↔ LIVE switches: Futures decides demo vs live environment
    // accounts; Prop decides evaluation-only vs funded accounts too.
    const modes = { futures: await getBotMode("futures").catch(() => "demo" as const), prop: await getBotMode("prop").catch(() => "demo" as const) };
    if (Date.now() - lastStatusLogAt > 10 * 60_000) {
      lastStatusLogAt = Date.now();
      const strats = await db.select({ accountId: autotradeStrategiesTable.accountId, enabled: autotradeStrategiesTable.enabled }).from(autotradeStrategiesTable).where(eq(autotradeStrategiesTable.managed, true));
      logger.info(
        `[autotrade] status: futures ${modes.futures}, prop ${modes.prop}; ${session ? SESSION_LABEL[session] : `off-session (suggestions only; lanes with ${OFF_SESSION_MIN_WINRATE * 100}%+ backtest wins still trade)`}; ` +
          (all.length
            ? all
                .map((a: AutotradeAccount) => {
                  const on = strats.filter((x: { accountId: string; enabled: boolean }) => x.accountId === a.id && x.enabled).length;
                  const why = !a.enabled ? "bot off" : !accountTradesInMode(a, modes) ? (a.propFirm ? "funded: Prop is in DEMO (evaluations only)" : `waiting for ${a.environment} mode`) : a.haltedReason ? `halted: ${a.haltedReason}` : on === 0 ? "no lanes qualified yet (pipeline grading)" : a.lastError ? `error: ${a.lastError}` : "trading";
                  const small = smallActive((riskStateOf((a as { riskState?: unknown }).riskState) as { small?: unknown }).small, a.lastCashBalance ?? a.lastEquity) ? ", small account mode" : "";
                  const blocks = sessionBlocks(a.id);
                  return `${a.label} (${a.environment}): ${why}, ${on} strategies on, equity ${a.lastEquity ?? "?"}${small}${blocks ? `; blocked this session: ${blocks}` : ""}`;
                })
                .join(" | ")
            : "no GenesisFX accounts connected") +
          (() => {
            const st = tradeLockerStreamStatus();
            if (!st.enabled) return "; stream: off (no developer key)";
            if (st.fatal) return `; stream: ${st.fatal}`;
            const live = st.accounts.filter((x) => x.subscribed).length;
            return st.connected ? `; stream: connected, ${live} account(s) live` : `; stream: down (${st.lastError ?? "connecting"}), polling REST`;
          })() +
          (() => {
            const o = oandaStatus();
            if (!o.configured) return "; backup prices: off";
            return o.lastUsedAt && Date.now() - o.lastUsedAt < 10 * 60_000 ? `; backup prices: OANDA used ${o.uses}x (TradeLocker history failing)` : "; backup prices: OANDA standing by";
          })() +
          (() => {
            if (!all.some((a: AutotradeAccount) => isTradovate(a))) return "";
            const d = databentoStatus();
            return !d.configured ? "; futures data: DATABENTO_API_KEY not set" : d.connected ? `; futures data: Databento live (${Object.entries(d.contracts).map(([r, c]) => `${r}=${c}`).join(", ") || "mapping"})` : `; futures data: Databento down (${d.lastError ?? "connecting"})`;
          })() +
          (() => {
            const a = alpacaStreamStatus();
            if (!a.enabled) return "; Alpaca stream: off";
            const part = (x: ReturnType<typeof alpacaStreamStatus>["stocks"]) => (x.live ? `${x.feed} live, ${x.symbols} symbols` : x.error ? `down (${x.error})` : x.symbols ? "connecting" : "idle");
            return `; Alpaca stream: stocks ${part(a.stocks)}, crypto ${part(a.crypto)}`;
          })(),
      );
    }
    // Prop accounts the bot isn't trading still get their Lucid rule tracking every 5 minutes.
    for (const acct of all.filter((a: AutotradeAccount) => isProp(a) && !(a.enabled && accountTradesInMode(a, modes)))) {
      if (Date.now() - (propObservedAt.get(acct.id) ?? 0) < 5 * 60_000) continue;
      propObservedAt.set(acct.id, Date.now());
      await tickPropAccount(acct, now, { observe: true }).catch((err) => logger.warn(`[prop] observe ${acct.label}: ${err instanceof Error ? err.message : String(err)}`));
    }
    // GenesisFX accounts the bot isn't trading (off, or idle in the other mode): read the
    // balance every 5 minutes so the app shows real cash, credit and margin. No trading.
    for (const acct of all.filter((a: AutotradeAccount) => !isProp(a) && !isTradovate(a) && !(a.enabled && accountTradesInMode(a, modes)))) {
      if (Date.now() - (balanceReadAt.get(acct.id) ?? 0) < 5 * 60_000) continue;
      balanceReadAt.set(acct.id, Date.now());
      await refreshBalance(acct).catch((err) => logger.warn(`[autotrade] balance read for ${acct.label}: ${err instanceof Error ? err.message : String(err)}`));
    }
    for (const acct of enabled.filter((a: AutotradeAccount) => accountTradesInMode(a, modes))) {
      await (isProp(acct) ? tickPropAccount(acct, now) : isTradovate(acct) ? tickTradovateAccount(acct, now, session) : tickAccount(acct, now, session)).then(() => trackTickHealth(acct, true)).catch(async (err) => {
        const message = err instanceof Error ? err.message : String(err);
        trackTickHealth(acct, false, message);
        logger.error({ err, accountId: acct.id }, "[autotrade] tick failed");
        // Only log a new error event when the message changes, so a broker
        // outage doesn't write one row a minute.
        if (message !== acct.lastError) {
          await logEvent({ accountId: acct.id, kind: "error", message });
        }
        await db
          .update(autotradeAccountsTable)
          .set({ lastError: message, lastTickAt: now })
          .where(eq(autotradeAccountsTable.id, acct.id));
      });
    }
  } finally {
    running = false;
  }
}

/** Off-session, lanes are scanned every 5 minutes instead of every minute. */
const OFF_SESSION_SCAN_MS = 5 * 60_000;
const lastOffSessionScan = new Map<string, number>();

const balanceReadAt = new Map<string, number>();

/**
 * Reads a GenesisFX account's balance without trading: cash (credit out),
 * credit, free margin and the equity the bot would trade with. Used for
 * accounts that are off or idle, and right after connecting.
 */
export async function refreshBalance(acct: AutotradeAccount): Promise<void> {
  const client = clientFor(acct);
  const state = await client.getAccountState(acct.brokerAccountId, acct.brokerAccNum);
  if (state.equity === null) return;
  // Open P&L from the positions, so the credit (equity − balance − open P&L) is found even when the state doesn't list it.
  const positions = await client.getPositions(acct.brokerAccountId, acct.brokerAccNum).catch(() => null);
  const openPnl = positions ? positions.reduce((a, p) => a + (p.unrealizedPl ?? 0), 0) : null;
  const funds = accountFunds({ balance: state.balance, equity: state.equity, raw: state.raw, leverage: acct.leverage, openPnl, ownerCredit: acct.tradeCreditUsd });
  const equity = await accountTradingEquity(acct, funds.cashEquity, openPnlOf(funds, state));
  await db
    .update(autotradeAccountsTable)
    .set({
      lastEquity: equity,
      lastCashBalance: funds.cashBalance,
      lastCredit: funds.credit,
      lastMarginAvailable: funds.freeMargin,
      // Credit moved: today's start follows, so it's never read as a loss.
      ...(creditChanged(acct.lastCredit, funds.credit) ? { dayStartEquity: equity, dayStartDate: lossPeriodKey(new Date()) } : {}),
    } as any)
    .where(eq(autotradeAccountsTable.id, acct.id));
  const flow = await trackCashFlows(acct, funds.cashBalance);
  // Same as a trading pass: money in or out moves the session start, the risk peak and the goals.
  if (flow !== 0) await rebaseForCashFlow(acct, flow);
}

// ── Small account mode (smallAccount.ts) ─────────────────────────────────────

/** Block reasons per account, this session window: accountId → { window start, reason → count }. */
const blockTally = new Map<string, { since: number; counts: Map<string, number> }>();
function noteBlock(accountId: string, reason: string): void {
  const since = sessionWindowStart(new Date()).getTime();
  let t = blockTally.get(accountId);
  if (!t || t.since !== since) {
    t = { since, counts: new Map() };
    blockTally.set(accountId, t);
  }
  const k = blockKey(reason);
  t.counts.set(k, (t.counts.get(k) ?? 0) + 1);
}
/** This session's top block reasons for an account ("" when none). */
export function sessionBlocks(accountId: string): string {
  const t = blockTally.get(accountId);
  return t ? topBlocks(t.counts) : "";
}

/** Start of the last full NY / London / Asia session before the current window (skipping a gap between sessions). */
export function previousSessionStart(now: Date): Date {
  let start = sessionWindowStart(now);
  for (let i = 0; i < 3; i++) {
    const before = new Date(start.getTime() - 60_000);
    start = sessionWindowStart(before);
    if (activeSession(before) !== null) return start;
  }
  return start;
}

async function lastBotEntryMs(accountId: string): Promise<number | null> {
  const [row] = await db
    .select({ at: sql<Date | null>`max(${autotradeEventsTable.createdAt})` })
    .from(autotradeEventsTable)
    .where(and(eq(autotradeEventsTable.accountId, accountId), eq(autotradeEventsTable.kind, "order_placed")));
  return row?.at ? new Date(row.at).getTime() : null;
}

/** Sessions already alerted for "no bot trade" (accountId → session start). */
const droughtAlerted = new Map<string, number>();

/** Small account mode for this pass: null when off; drought = the previous session had no bot entry. */
async function smallFor(acct: AutotradeAccount, cash: number | null, now: Date, session: SessionName | null): Promise<{ drought: boolean; maxLots: number | null } | null> {
  const rs = riskStateOf((acct as { riskState?: unknown }).riskState) as { small?: unknown };
  if (!smallActive(rs.small, cash)) return null;
  const prev = previousSessionStart(now).getTime();
  const last = await lastBotEntryMs(acct.id);
  const drought = inDrought(last, prev);
  if (drought && session && droughtAlerted.get(acct.id) !== prev) {
    droughtAlerted.set(acct.id, prev);
    await logEvent({
      accountId: acct.id,
      kind: "no_trade_session",
      message: `No bot trade in the last session${last ? ` (last bot entry ${new Date(last).toISOString().slice(0, 16).replace("T", " ")} UTC)` : ""}. Small account mode loosens for this session: learning lanes with a backtest edge may trade, edge bar ${SMALL_ACCOUNT.droughtEdge.minE} / EV ${SMALL_ACCOUNT.droughtEdge.minEV}R, still the minimum lot with a stop and the 1H trend.`,
    });
  }
  return { drought, maxLots: smallSettingsOf(rs.small).maxLots };
}

// ── Sprint risk level (sprint.ts, demo only) ──────────────────────────────────

const sprintLastBlock = new Map<string, string>();

/** Sprint for this pass: null when off (or just graduated); block = no more entries today. */
async function sprintFor(acct: AutotradeAccount, cash: number, now: Date, openPositions: number): Promise<{ riskPct: number; note: string; block: string | null } | null> {
  const rs = riskStateOf((acct as { riskState?: unknown }).riskState) as { sprint?: unknown };
  if (!sprintOn(rs.sprint, acct.environment)) return null;
  const st = sprintStateOf(rs.sprint);
  const step = sprintStep(cash, st.startCash);
  if (step.graduate) {
    // Grown 5× from the start: back to normal risk (auto risk / small account mode), more trades.
    const next = { ...rs, sprint: { ...st, on: false, graduatedAt: now.toISOString() } };
    await db.update(autotradeAccountsTable).set({ riskState: next, updatedAt: now } as any).where(eq(autotradeAccountsTable.id, acct.id));
    (acct as { riskState?: unknown }).riskState = next;
    await logEvent({ accountId: acct.id, kind: "sprint", message: `${step.note}: cash ${cash.toFixed(2)}. Normal risk and more trades from here.` });
    return null;
  }
  const dayStart = nyDayStart(now, nyClock(now).minutes);
  const entriesToday = await countTradesSince(acct.id, dayStart);
  const closed = (await db
    .select({ pnl: autotradeTradesTable.pnl })
    .from(autotradeTradesTable)
    .where(and(eq(autotradeTradesTable.accountId, acct.id), sql`${autotradeTradesTable.strategyId} is not null`, sql`${autotradeTradesTable.side} <> 'adjust'`, gte(autotradeTradesTable.closedAt, dayStart)))) as Array<{ pnl: number | null }>;
  const winsToday = closed.filter((r) => (r.pnl ?? 0) > 0).length;
  const lossesToday = closed.filter((r) => (r.pnl ?? 0) < 0).length;
  const block = sprintDayBlock({ entriesToday, winsToday, lossesToday, open: openPositions, maxTrades: step.tradesPerDay, maxWins: step.winsPerDay });
  if (block && sprintLastBlock.get(acct.id) !== block && !/one trade at a time/.test(block)) {
    await logEvent({ accountId: acct.id, kind: "sprint", message: `${block} (${step.note})` });
  }
  sprintLastBlock.set(acct.id, block ?? "");
  return { riskPct: step.riskPct, note: step.note, block };
}

async function tickAccount(acct: AutotradeAccount, now: Date, session: SessionName | null = activeSession(now)): Promise<void> {
  if (acct.environment === "live" && !liveTradingAllowed()) {
    throw new Error("Live account skipped: set AUTOTRADE_ALLOW_LIVE=true to trade live");
  }
  const client = clientFor(acct);
  let rules = rulesOf(acct);

  const state = await client.getAccountState(acct.brokerAccountId, acct.brokerAccNum);
  if (state.equity === null) throw new Error("Could not read account equity from TradeLocker");
  // Real cash only: trade credit adds buying power but is never risked (accountFunds.ts).
  // Credit = equity − balance − open P&L; sum the positions when the state doesn't carry open P&L.
  const openPnl = stateHasOpenPnl(state.raw)
    ? null
    : await client.getPositions(acct.brokerAccountId, acct.brokerAccNum).then((ps) => ps.reduce((a, p) => a + (p.unrealizedPl ?? 0), 0)).catch(() => null);
  const funds = accountFunds({ balance: state.balance, equity: state.equity, raw: state.raw, leverage: acct.leverage, openPnl, ownerCredit: acct.tradeCreditUsd });
  // Demo accounts with starting capital (e.g. $500) size and pace from that; live from the broker's cash, always.
  const equity = await accountTradingEquity(acct, funds.cashEquity, openPnlOf(funds, state));
  // Dec 15: a typed "bot balance" or trade credit no longer applies on live. Clear them once and start the
  // session from the real cash, so the switch doesn't show as a gain or loss.
  // Dec 16: tradeCreditUsd now only holds credit the owner confirmed inside Balance (balance-is-credit), so it stays.
  if (acct.environment === "live" && acct.liveCapitalUsd) {
    const was = `bot balance $${acct.liveCapitalUsd}`;
    await db.update(autotradeAccountsTable).set({ liveCapitalUsd: null, liveCapitalSetAt: null, dayStartEquity: equity, dayStartDate: lossPeriodKey(now) } as any).where(eq(autotradeAccountsTable.id, acct.id));
    await logEvent({ accountId: acct.id, kind: "settings", message: `Typed ${was} cleared: risk now follows the broker's real cash balance (${funds.cashBalance?.toFixed(2) ?? "?"} cash, ${equity.toFixed(2)} with open P&L)` });
    acct.liveCapitalUsd = null;
    acct.dayStartEquity = equity;
    acct.dayStartDate = lossPeriodKey(now);
  }
  // Credit appeared, changed or went away: today's start moves with it, so taking credit out of
  // equity never counts as a trading loss (and a halt it caused is lifted).
  if (creditChanged(acct.lastCredit, funds.credit)) {
    acct.dayStartEquity = equity;
    acct.dayStartDate = lossPeriodKey(now);
    if (acct.haltedReason && LOSS_LIMIT_HALT.test(acct.haltedReason)) {
      await db.update(autotradeAccountsTable).set({ haltedReason: null, haltedAt: null } as any).where(eq(autotradeAccountsTable.id, acct.id));
      await logEvent({ accountId: acct.id, kind: "resume", message: "Halt lifted: it came from trade credit leaving the equity, not from trading" });
      acct.haltedReason = null;
    }
  }

  // The loss limit belongs to the trading session (New York, Asia, or the gap between):
  // a new session starts it fresh from the cash at that moment, and a halt the loss
  // limit caused in the last session lifts on its own. Other halts still wait for you.
  const today = lossPeriodKey(now);
  if (lossHaltExpired(acct.haltedReason, (acct as { haltedAt?: Date | null }).haltedAt, now)) {
    await db.update(autotradeAccountsTable).set({ haltedReason: null, haltedAt: null } as any).where(eq(autotradeAccountsTable.id, acct.id));
    await logEvent({ accountId: acct.id, kind: "resume", message: `New ${lossPeriodLabel(now)}: the loss limit starts fresh, halt lifted` });
    acct.haltedReason = null;
  }
  // Same-day capital resets start the day at the reset amount (capitalMath.dayStartFor).
  let dayStartEquity = await accountDayStart(acct, today, equity);
  // Live: the session start is the broker's equity when the session began, plus every deposit or
  // withdrawal since, recomputed each pass from the recorded transfers. Transfers never make a session
  // negative (or positive), whatever order they land in, and a stale write can't stick.
  if (acct.environment === "live") {
    const rs = riskStateOf((acct as { riskState?: unknown }).riskState);
    let sess = rs.session;
    if (!sess || sess.key !== today || creditChanged(acct.lastCredit, funds.credit)) {
      sess = { key: today, startEquity: equity, at: now.toISOString() };
      const next = { ...rs, session: sess };
      await db.update(autotradeAccountsTable).set({ riskState: next } as any).where(eq(autotradeAccountsTable.id, acct.id));
      (acct as { riskState?: unknown }).riskState = next;
    }
    dayStartEquity = sessionStartWithFlows(sess.startEquity, await netFlowsSince(acct.id, new Date(sess.at)));
  }
  await db
    .update(autotradeAccountsTable)
    .set({
      dayStartDate: today,
      dayStartEquity,
      lastEquity: equity,
      lastCashBalance: funds.cashBalance,
      lastCredit: funds.credit,
      lastMarginAvailable: funds.freeMargin,
      lastTickAt: now,
      lastError: null,
    } as any)
    .where(eq(autotradeAccountsTable.id, acct.id));

  // Deposits / withdrawals for the journal (cash changes the trades don't explain).
  const flow = await trackCashFlows(acct, funds.cashBalance, now).catch((err) => {
    logger.warn(`[autotrade] cash flows for ${acct.label}: ${err instanceof Error ? err.message : String(err)}`);
    return 0;
  });
  await foldUnmatchedIntoFlows(acct, now).catch((err) => logger.warn(`[autotrade] fold cash lines for ${acct.label}: ${err instanceof Error ? err.message : String(err)}`));
  if (flow !== 0 && acct.environment === "live") {
    // Money in or out isn't a trading result: the auto-risk peak and goals move with it (rebase), and
    // the session start is recomputed from the recorded transfers, so a withdrawal can't trip the loss
    // limit or the drawdown halt, and a deposit doesn't show as profit.
    await rebaseForCashFlow(acct, flow);
  }
  if (acct.environment === "live") {
    const sess = riskStateOf((acct as { riskState?: unknown }).riskState).session;
    if (sess) {
      dayStartEquity = sessionStartWithFlows(sess.startEquity, await netFlowsSince(acct.id, new Date(sess.at)));
      await db.update(autotradeAccountsTable).set({ dayStartEquity } as any).where(eq(autotradeAccountsTable.id, acct.id));
      acct.dayStartEquity = dayStartEquity;
    }
  }

  // Cash gone = blown: leftover credit isn't money to trade with.
  const blown = blownReason(funds);
  if (blown && !acct.haltedReason) {
    await haltAndFlatten(acct, blown);
    return;
  }

  // Auto risk engine: risk %, open trades and the session loss limit follow the cash (autoRisk.ts).
  const auto = await autoPlanFor(acct, equity, rules, funds.cashBalance).catch((err) => {
    logger.warn(`[autotrade] auto risk for ${acct.label}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  });
  if (auto) rules = { ...rules, maxDailyLossPct: auto.sessionLossPct, maxOpenPositions: Math.max(1, auto.maxOpen) };
  // A drawdown halt lifts by itself once the cash has come back (e.g. hand trades won it back).
  if (auto && acct.haltedReason && /^Auto risk: down/.test(acct.haltedReason)) {
    const rs = riskStateOf((acct as { riskState?: unknown }).riskState);
    const closed = funds.cashBalance !== null && funds.cashBalance > 0 ? funds.cashBalance : equity;
    const mode = profileOf((acct as { riskProfile?: string }).riskProfile) === "aggressive" ? "aggressive" : "standard";
    if (drawdownHaltLiftable(closed, rs.peakCash, mode)) {
      await db.update(autotradeAccountsTable).set({ haltedReason: null, haltedAt: null, updatedAt: now } as any).where(eq(autotradeAccountsTable.id, acct.id));
      await logEvent({ accountId: acct.id, kind: "resume", message: `Halt lifted: cash is back to ${closed.toFixed(2)} (peak ${(rs.peakCash ?? 0).toFixed(2)}), so the drawdown halt no longer applies` });
      acct.haltedReason = null;
    }
  }
  // Down 30% from the peak cash: halt (open trades stay protected) until you clear it, which starts a new peak.
  if (auto?.block && !acct.haltedReason) {
    await db.update(autotradeAccountsTable).set({ haltedReason: auto.block, haltedAt: now, updatedAt: now } as any).where(eq(autotradeAccountsTable.id, acct.id));
    await logEvent({ accountId: acct.id, kind: "halt", message: auto.block });
    acct.haltedReason = auto.block;
  }

  if (!acct.haltedReason && dailyLossBreached(rules, equity, dayStartEquity)) {
    const dd = dailyDrawdownPct(equity, dayStartEquity).toFixed(2);
    await haltAndFlatten(acct, `Session loss limit hit: down ${dd}% this ${lossPeriodLabel(now)} (limit ${rules.maxDailyLossPct}%)`, { scope: "bot" });
    return;
  }
  // Protect every open position (stop at the broker, stop enforced, trail) even while halted:
  // a halt stops new entries, never the protection of trades already open.
  await trailOpenPositions(acct, client).catch((err) => logger.warn(`[autotrade] protecting positions for ${acct.label}: ${err instanceof Error ? err.message : String(err)}`));
  if (acct.haltedReason) return;
  // Following a copy group: this account only takes the leader's trades.
  if (await followingGroup(acct.id).catch(() => null)) return;

  // Weekly goal: pace check, and a permission request when behind.
  await updateGoal(acct, equity, rules.maxDailyLossPct, now, (e) => logEvent(e)).catch((err) =>
    logger.warn(`[autotrade] weekly goal for ${acct.label}: ${err instanceof Error ? err.message : String(err)}`),
  );

  const strategies = await db
    .select()
    .from(autotradeStrategiesTable)
    .where(
      and(
        eq(autotradeStrategiesTable.accountId, acct.id),
        eq(autotradeStrategiesTable.enabled, true),
        // Only the pipeline's lanes trade; hand-made strategies are retired.
        eq(autotradeStrategiesTable.managed, true),
      ),
    );
  if (strategies.length === 0) return;
  // Learn each market's normal spread (wide-spread guard, spreadWatch.ts).
  await sampleSpreads(acct, client, strategies.map((x: { symbol: string }) => x.symbol), now).catch(() => undefined);
  if (!session) {
    const last = lastOffSessionScan.get(acct.id) ?? 0;
    if (now.getTime() - last < OFF_SESSION_SCAN_MS) return;
    lastOffSessionScan.set(acct.id, now.getTime());
  }

  let positions: TlPosition[] = await client.getPositions(acct.brokerAccountId, acct.brokerAccNum);
  // Small account mode: more trades at the minimum lot; drought loosens after a session with none.
  // Sprint (demo only) comes first; it hands back to normal risk once it graduates.
  // The bot's trading equity (your demo balance setting, if set), so a $100 demo sprint sizes from $100.
  const sprint = await sprintFor(acct, equity, now, positions.length).catch((err) => {
    logger.warn(`[autotrade] sprint for ${acct.label}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  });
  if (sprint?.block) return;
  const small = sprint
    ? null
    : await smallFor(acct, funds.cashBalance ?? equity, now, session).catch((err) => {
        logger.warn(`[autotrade] small account mode for ${acct.label}: ${err instanceof Error ? err.message : String(err)}`);
        return null;
      });
  const placedThisPass = new Set<number>();
  // The trades-per-day cap still counts the UTC day (`today` is the loss-limit session key).
  let tradesToday = await countTradesSince(acct.id, new Date(`${utcDate(now)}T00:00:00.000Z`));
  // Orders this session (counted for the status line; no cap).
  let sessionTrades = await countTradesSince(acct.id, sessionWindowStart(now));

  const weekOpen = fxWeekOpen(now);
  const is247 = (symbol: string) => {
    const c = canonicalSymbol(symbol);
    return c ? trades247(c) : false;
  };
  const laneErrors: string[] = [];
  for (const strat of strategies) {
    // Gold, indices and FX are closed over the weekend: don't ask for their bars (crypto keeps trading).
    if (!weekOpen && !is247(strat.symbol)) {
      laneChecks.set(strat.id, { at: now.getTime(), bars: 0, newestBarAt: null, note: "market closed for the weekend" });
      continue;
    }
    let placed = false;
    try {
      placed = await tickStrategy(acct, strat, rules, client, {
        now,
        equity,
        dayStartEquity,
        positions,
        tradesToday,
        sessionTrades,
        session,
        placed: placedThisPass,
        freeMargin: funds.freeMargin,
        leverage: funds.leverage,
        auto,
        small,
        sprint,
        cash: funds.cashBalance,
      });
    } catch (err) {
      // One lane's trouble (a symbol with no data, a bad instrument) skips that lane only; the others still trade.
      const message = err instanceof Error ? err.message : String(err);
      laneErrors.push(`${strat.symbol} ${strat.timeframe}: ${message}`);
      laneChecks.set(strat.id, { at: now.getTime(), bars: 0, newestBarAt: null, note: `error: ${message.slice(0, 140)}` });
      continue;
    }
    if (placed) {
      tradesToday++;
      sessionTrades++;
      positions = await client.getPositions(acct.brokerAccountId, acct.brokerAccNum, { fresh: true });
    }
  }
  // Only when every lane that ran failed is the account itself in trouble (and alerted on).
  const ran = strategies.filter((st) => weekOpen || is247(st.symbol)).length;
  if (ran > 0 && laneErrors.length === ran) throw new Error(laneErrors[0]!);
  if (laneErrors.length) logger.warn(`[autotrade] ${acct.label}: ${laneErrors.length} lane(s) skipped this pass: ${laneErrors.slice(0, 3).join("; ")}`);
}

export async function countTradesSince(accountId: string, since: Date): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(autotradeEventsTable)
    .where(
      and(
        eq(autotradeEventsTable.accountId, accountId),
        eq(autotradeEventsTable.kind, "order_placed"),
        gte(autotradeEventsTable.createdAt, since),
      ),
    );
  return row?.n ?? 0;
}

/** Returns true if an order was sent. */

// ── Pattern lanes (HTF thesis, 5m entry) ─────────────────────────────────────

const playedTheses = new Map<string, number>();

/** Last evaluation per lane (strategy id), for the pipeline card. */
export const laneChecks = new Map<string, { at: number; bars: number; newestBarAt: number | null; note: string }>();
/** Current higher-timeframe thesis per pattern lane. */
export const mtfTheses = new Map<string, string>();

/** Evaluator for mtf_pattern lanes: thesis from broker bars on params.thesisTf, entry on the strategy's 5m bars. */
async function mtfEvaluator(client: TradeLockerClient, acct: AutotradeAccount, ins: TlInstrument, strat: AutotradeStrategy, nowMs: number) {
  const thesisTf = String((strat.params as Record<string, unknown> | null)?.thesisTf ?? "1H");
  const htfMs = timeframeMs(thesisTf) ?? 3_600_000;
  const htfRaw = await client.getBars(acct.brokerAccNum, ins, thesisTf, nowMs - 320 * htfMs, nowMs);
  const htf = closedBars(htfRaw, htfMs, nowMs);
  const entry = (strat.params as Record<string, unknown> | null)?.entry === "orb" ? "orb" : "bos";
  const thesis = detectThesis(htf.slice(-300), htfMs);
  const orbMinutes = Number((strat.params as Record<string, unknown> | null)?.orbMinutes) || undefined;
  mtfTheses.set(strat.id, thesis ? `${thesis.kind.replace(/_/g, " ")} ${thesis.side === "buy" ? "long" : "short"} thesis, target ${thesis.target.toFixed(2)}` : "no live pattern");
  return { evaluate: (ltf: Bar[]) => (thesis ? mtfEntry(thesis, ltf, entry, strat.symbol, orbMinutes) : null), warmup: 60, window: 200, backup: isBackup(htfRaw) };
}


// ── Trailing stops ───────────────────────────────────────────────────────────

interface TrackedTrade {
  entry: number;
  risk: number;
  /** Stop as first placed, for the journal. */
  initialStop: number;
  stop: number;
  target: number | null;
  best: number;
  side: Side;
  symbol: string | null;
  strategyId: string | null;
  lots: number | null;
  openedAt: Date;
  why: string;
  lastPrice: number | null;
  lastPl: number | null;
  trailed: boolean;
  /** The bot's own position (tagged / recorded) whose order record is missing: protected with an emergency stop. */
  adopted?: boolean;
  /** Opened by hand: the bot never closes it, never enforces a stop on it and never replaces the owner's stop. */
  hand?: boolean;
  /** When the bot first saw it (hand trades: start of the grace to set a stop). */
  firstSeenMs?: number;
  handAlerted?: boolean;
  handStopTried?: boolean;
  /** The bot order event matched to this position, so it can't be matched to another. */
  botOrderKey?: string;
  /** Set once the bot closed it at market because price went through the stop. */
  enforcing?: boolean;
  /** The lane and its stat card behind the entry (tradeBasis.ts), as stamped on the order. */
  basis?: TradeBasis | null;
}
const trailState = new Map<string, TrackedTrade>();

/**
 * What the bot knows about one open position (key "<accountId>:<positionId>",
 * the trades dashboard's id): its lane and the stat card it entered on.
 */
export function trackedTradeInfo(key: string): { strategyId: string | null; why: string; basis: TradeBasis | null; hand: boolean; adopted: boolean; stop: number | null; initialStop: number | null; target: number | null; trailed: boolean; brokerCheckedAt: number | null } | null {
  const st = trailState.get(key);
  if (!st) return null;
  const px = (v: number | null | undefined) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null);
  // What's actually set at the broker wins (owner, Dec 17): the SL / TP orders TradeLocker holds on
  // the position, read every 30 s. A hand trade with none shows none (never the 1% journal reference).
  const b = brokerSet.get(key);
  const stop = b ? b.stop : st.hand ? null : px(st.stop);
  const target = b ? b.target : st.hand ? null : px(st.target);
  const initialStop = st.hand ? (b?.firstStop ?? null) : px(st.initialStop);
  return { strategyId: st.strategyId, why: st.why, basis: st.basis ?? null, hand: !!st.hand, adopted: !!st.adopted, stop: px(stop), initialStop: px(initialStop), target: px(target), trailed: !!st.trailed, brokerCheckedAt: b?.at ?? null };
}

/** The SL / TP TradeLocker holds on each open position ("<accountId>:<positionId>"), from its working orders. */
const brokerSet = new Map<string, { stop: number | null; target: number | null; firstStop: number | null; at: number }>();
/** Last time each account's broker stops were read over REST (the stream doesn't carry them). */
const stopAudit = new Map<string, number>();
const STOP_AUDIT_MS = 30_000;
/** First time a position's owner couldn't be read from the broker's orders. */
const unknownSince = new Map<string, number>();
/** A position whose opening order still isn't in the broker's history after this is treated as a hand trade (left alone). */
const UNKNOWN_OWNER_MS = 2 * 60_000;

const ownerOrdersCache = new Map<string, { at: number; history: HistoryOrder[]; working: HistoryOrder[] }>();

/** Bot order events (own lanes and copies) for this account, newest first. */
async function botOrderEvents(acctId: string): Promise<any[]> {
  return db
    .select()
    .from(autotradeEventsTable)
    .where(and(eq(autotradeEventsTable.accountId, acctId), eq(autotradeEventsTable.kind, "order_placed")))
    .orderBy(desc(autotradeEventsTable.createdAt))
    .limit(300);
}

/**
 * Owner of each position (ownership.ts): from the order that opened it, read
 * from TradeLocker's orders (last 7 days plus working orders), matched against
 * the bot's recorded order ids and its "wick-" tag. Cached per position.
 */
async function ownersFor(
  acct: AutotradeAccount,
  client: TradeLockerClient,
  positions: TlPosition[],
  events: any[],
): Promise<Map<string, { owner: Owner; openingOrderIds: string[] }>> {
  const out = new Map<string, { owner: Owner; openingOrderIds: string[] }>();
  const todo = positions.filter((p) => {
    const k = knownOwner(acct.id, p.id);
    if (k) out.set(p.id, { owner: k, openingOrderIds: [] });
    return !k;
  });
  if (!todo.length) return out;
  const nowMs = Date.now();
  // A position still unidentified is re-checked at most every 15s (TradeLocker sits behind Cloudflare's rate limits).
  const cached = ownerOrdersCache.get(acct.id);
  const brandNew = todo.some((p) => !unknownSince.has(`${acct.id}:${p.id}`));
  let history: HistoryOrder[];
  let working: HistoryOrder[];
  if (cached && !brandNew && nowMs - cached.at < 15_000) ({ history, working } = cached);
  else {
    [history, working] = await Promise.all([
      client.getOrdersHistory(acct.brokerAccountId, acct.brokerAccNum, { from: nowMs - 7 * 86_400_000, to: nowMs }).catch(() => [] as HistoryOrder[]),
      client.getOpenOrders(acct.brokerAccountId, acct.brokerAccNum).catch(() => [] as HistoryOrder[]),
    ]);
    ownerOrdersCache.set(acct.id, { at: nowMs, history, working });
  }
  const botIds = new Set<string>(events.map((e: { brokerOrderId: string | null }) => e.brokerOrderId).filter((x: string | null): x is string => !!x));
  for (const p of todo) {
    const r = positionOwner(p.id, [...history, ...working], botIds);
    rememberOwner(acct.id, p.id, r.owner);
    out.set(p.id, r);
  }
  return out;
}

function roundPrice(p: number): number {
  const a = Math.abs(p);
  return Number(p.toFixed(a >= 1000 ? 2 : a >= 10 ? 3 : 5));
}

/**
 * Protects every open position on the account, every pass (5 seconds), whether
 * the bot is on, off or halted (Dec 2026: a gold long ran far through its
 * trailing stop while nothing was watching it). Per position:
 *   1. Know its stop: the bot's own order (stop/target from order_placed), or,
 *      for a position the bot can't match, an emergency stop 1% away.
 *   2. The broker must hold a stop: read every 30s over REST; when it has
 *      none, set it; if that's refused, close the position.
 *   3. The bot enforces the stop itself: price at or through it and the
 *      position still open → close at market now.
 *   4. Trail (trailing.ts): follow profits, break-even once 20% of the way to
 *      the target. A stop move the broker refuses still counts for step 3.
 * Each step is guarded on its own, so one failure never skips the others.
 */
async function trailOpenPositions(acct: AutotradeAccount, client: TradeLockerClient): Promise<void> {
  // Estimated closes get their real fills from TradeLocker's order history.
  await reconcileFills(acct, client).catch((err) => logger.warn(`[autotrade] fills for ${acct.label}: ${err instanceof Error ? err.message : String(err)}`));
  await findUnrecordedTrades(acct, client).catch((err) => logger.warn(`[autotrade] unrecorded trades for ${acct.label}: ${err instanceof Error ? err.message : String(err)}`));
  let positions = await client.getPositions(acct.brokerAccountId, acct.brokerAccNum);
  const liveKeys = new Set(positions.map((p) => `${acct.id}:${p.id}`));
  for (const [k, st] of trailState) {
    if (!k.startsWith(`${acct.id}:`) || liveKeys.has(k)) continue;
    trailState.delete(k);
    brokerSet.delete(k);
    forgetOwner(acct.id, k.slice(acct.id.length + 1));
    await journalClosedTrade(acct, k.slice(acct.id.length + 1), st).catch((err) =>
      logger.warn(`[autotrade] journal write failed: ${err instanceof Error ? err.message : String(err)}`),
    );
    // Copy trading: a leader's close reaches its followers (bot trades only; a hand trade closing never
    // closes anyone's copies); a follower's own close settles its copy record.
    if (!st.hand) void mirrorTradeLockerClose(acct, { symbol: st.symbol, side: st.side, entry: st.entry }).catch((err) => logger.warn(`[copy] mirror close: ${err instanceof Error ? err.message : String(err)}`));
    void settleFollowerLinks(acct, positions).catch(() => undefined);
  }
  for (const k of unknownSince.keys()) if (k.startsWith(`${acct.id}:`) && !liveKeys.has(k)) unknownSince.delete(k);
  if (!positions.length) return;

  // Broker stops: REST every 30s (or now, when there's a position we haven't seen).
  const unseen = positions.some((p) => !trailState.has(`${acct.id}:${p.id}`));
  if (unseen || Date.now() - (stopAudit.get(acct.id) ?? 0) >= STOP_AUDIT_MS) {
    const [fresh, working] = await Promise.all([
      client.getPositions(acct.brokerAccountId, acct.brokerAccNum, { fresh: true }).catch(() => null),
      client.getOpenOrders(acct.brokerAccountId, acct.brokerAccNum).catch(() => null),
    ]);
    if (fresh) {
      stopAudit.set(acct.id, Date.now());
      const byId = new Map(fresh.map((p) => [p.id, p.hasStop ?? null]));
      positions = positions.map((p) => ({ ...p, hasStop: byId.has(p.id) ? byId.get(p.id)! : p.hasStop ?? null }));
      // The real SL / TP on each position: its stop and limit orders at the broker.
      if (working) {
        const at = Date.now();
        for (const p of fresh) {
          const lv = brokerLevels(p, working);
          // hasStop from the row is the tie-breaker when the order list missed the stop.
          const stop = lv.stop ?? null;
          const key = `${acct.id}:${p.id}`;
          const prev = brokerSet.get(key);
          brokerSet.set(key, { stop, target: lv.target, firstStop: prev?.firstStop ?? stop, at });
          // Hand trades: the journal's R comes from the owner's real stop, not the 1% reference.
          const st = trailState.get(key);
          if (st?.hand && stop !== null) {
            if (!prev?.firstStop) {
              st.initialStop = stop;
              st.risk = Math.abs(st.entry - stop) || st.risk;
            }
            st.stop = stop;
            st.target = lv.target;
          } else if (st?.hand) st.target = lv.target;
        }
      }
    }
  }

  // Hand-trade cap: load this session's hand trades from the journal once per window.
  if (!handSeeded(acct.id, new Date())) {
    const since = sessionWindowStart(new Date());
    const rows = await db
      .select({ positionId: autotradeTradesTable.positionId, meta: autotradeTradesTable.meta })
      .from(autotradeTradesTable)
      .where(and(eq(autotradeTradesTable.accountId, acct.id), gte(autotradeTradesTable.openedAt, since)))
      .catch(() => null);
    if (rows) seedHandTrades(acct.id, new Date(), rows.filter((r) => (r.meta as { manual?: boolean } | null)?.manual === true).map((r) => r.positionId));
  }

  const orders = await botOrderEvents(acct.id);
  const instruments = await client.getInstruments(acct.brokerAccountId, acct.brokerAccNum);
  // Who opened each new position: the bot or the owner's hand (ownership.ts).
  const fresh = positions.filter((p) => !trailState.has(`${acct.id}:${p.id}`));
  const owners = fresh.length ? await ownersFor(acct, client, fresh, orders) : new Map<string, { owner: Owner; openingOrderIds: string[] }>();
  // Bot orders already matched to a position can't be matched to another.
  const claimed = new Set<string>([...trailState.entries()].filter(([k, st]) => k.startsWith(`${acct.id}:`) && st.botOrderKey).map(([, st]) => st.botOrderKey!));

  for (const p of positions) {
    try {
      await protectPosition(acct, client, p, orders, instruments, owners.get(p.id) ?? { owner: "unknown", openingOrderIds: [] }, claimed);
    } catch (err) {
      await logEvent({
        accountId: acct.id,
        kind: "protect_failed",
        message: `Could not check position ${p.id}: ${err instanceof Error ? err.message : String(err)}. Check it at the broker.`,
      });
    }
  }
  // Keep the desk bus's view of this account's open positions current.
  syncAccount(
    "genesisfx",
    acct.id,
    acct.environment === "live",
    [...trailState.entries()].filter(([k, st]) => liveKeys.has(k) && st.symbol).map(([, st]) => ({ symbol: st.symbol!, dir: st.side === "buy" ? "long" : "short" })),
  );
}

/** Hand trades (ownership.ts handTradeAction): alert when there's no broker stop; in "guard" mode, after the grace, one wide safety stop. Never a close. */
async function handleHandTrade(acct: AutotradeAccount, client: TradeLockerClient, p: TlPosition, st: TrackedTrade, ins: TlInstrument | undefined): Promise<void> {
  const side = st.side;
  let price = 0;
  if (ins) {
    const q = await client.getQuote(acct.brokerAccNum, ins).catch(() => null);
    if (q) {
      if (st.symbol) setLive(st.symbol, (q.bid + q.ask) / 2, "tradelocker");
      price = side === "buy" ? q.bid : q.ask;
      st.lastPrice = price;
    }
  }
  st.lastPl = p.unrealizedPl;
  st.best = side === "buy" ? Math.max(st.best, price || st.best) : Math.min(st.best, price || st.best);
  // The owner set (or put back) a stop: a later removal gets a fresh alert.
  if (p.hasStop === true) {
    st.handAlerted = false;
    st.handStopTried = false;
    return;
  }
  const pct = Number(process.env.AUTOTRADE_EMERGENCY_STOP_PCT) > 0 ? Number(process.env.AUTOTRADE_EMERGENCY_STOP_PCT) : 1;
  const graceSec = Number(process.env.AUTOTRADE_HAND_STOP_GRACE_SEC);
  const mode = handModeFromEnv(process.env.AUTOTRADE_HAND_TRADES);
  const nowMs = Date.now();
  const act = handTradeAction({
    mode,
    hasStop: p.hasStop,
    firstSeenMs: st.firstSeenMs ?? nowMs,
    nowMs,
    graceMs: graceSec > 0 ? graceSec * 1000 : HAND_STOP_GRACE_MS,
    side,
    price,
    stopPct: pct,
    alreadyAlerted: !!st.handAlerted,
    alreadyTried: !!st.handStopTried,
  });
  const what = `${side === "buy" ? "long" : "short"} ${p.qty} ${st.symbol ?? ""} @ ${p.avgPrice}`.replace(/\s+/g, " ");
  if (act.kind === "alert") {
    st.handAlerted = true;
    const grace = Math.round((graceSec > 0 ? graceSec : HAND_STOP_GRACE_MS / 1000));
    await logEvent({
      accountId: acct.id,
      kind: "hand_no_stop",
      symbol: st.symbol,
      side,
      entryPrice: p.avgPrice,
      message:
        mode === "guard"
          ? `Your ${what} has no stop at the broker. The bot won't close it or change your stop. If there's still no stop in ${grace}s, it adds one safety stop ${pct}% from the price at that moment.`
          : `Your ${what} has no stop at the broker. The bot won't touch it: set your stop.`,
    });
    return;
  }
  if (act.kind !== "set_stop") return;
  st.handStopTried = true;
  const stop = roundPrice(act.stop);
  try {
    await client.modifyPosition(acct.brokerAccNum, p.id, { stopLoss: stop });
    st.stop = stop;
    await logEvent({
      accountId: acct.id,
      kind: "hand_stop_set",
      symbol: st.symbol,
      side,
      stopLoss: stop,
      message: `Your ${what} still had no stop: safety stop set at ${stop} (${pct}% from ${roundPrice(price)}). Move or remove it at the broker as you like; the bot won't change it again or close the trade.`,
    });
    stopAudit.delete(acct.id); // confirm on the next pass
  } catch (err) {
    if (alreadyClosed(err)) return;
    // Refused: tell the owner. Never close a hand trade.
    await logEvent({
      accountId: acct.id,
      kind: "hand_no_stop",
      symbol: st.symbol,
      side,
      entryPrice: p.avgPrice,
      message: `Your ${what} has no stop and the broker refused a safety stop at ${stop} (${err instanceof Error ? err.message : String(err)}). The trade was left open: set your stop at the broker.`,
    });
  }
}

async function protectPosition(
  acct: AutotradeAccount,
  client: TradeLockerClient,
  p: TlPosition,
  orders: any[],
  instruments: TlInstrument[],
  ownership: { owner: Owner; openingOrderIds: string[] },
  claimed: Set<string>,
): Promise<void> {
  const key = `${acct.id}:${p.id}`;
  const side: Side = /sell|short/i.test(p.side) ? "sell" : "buy";
  const ins = instruments.find((i) => i.tradableInstrumentId === p.tradableInstrumentId);
  let st = trailState.get(key);
  if (!st) {
    const nowMs = Date.now();
    const insSymbol = ins ? canonicalSymbol(ins.name) : null;
    let owner = ownership.owner;
    // The bot's order behind it: by the broker's order id, or (a just-placed order whose history
    // hasn't landed) a recent unclaimed order on the same symbol and side. Never for a hand trade.
    const ev = owner === "hand" ? null : matchBotOrder({ avgPrice: p.avgPrice, side: p.side, symbol: insSymbol }, orders, { openingOrderIds: ownership.openingOrderIds, claimed, nowMs });
    if (owner === "unknown") {
      if (ev) owner = "bot";
      else {
        // Not in the broker's orders yet: leave it alone. Still unknown after 2 minutes → the owner's own (hands off).
        const since = unknownSince.get(key) ?? nowMs;
        unknownSince.set(key, since);
        if (nowMs - since < UNKNOWN_OWNER_MS) return;
        owner = "hand";
      }
      rememberOwner(acct.id, p.id, owner);
    }
    unknownSince.delete(key);
    if (owner === "bot" && ev && ev.stopLoss !== null && Math.abs(p.avgPrice - ev.stopLoss) > 0) {
      // The signal that led to the order, for the journal's "why".
      const [sig] = ev.strategyId
        ? await db
            .select({ message: autotradeEventsTable.message })
            .from(autotradeEventsTable)
            .where(and(eq(autotradeEventsTable.strategyId, ev.strategyId), eq(autotradeEventsTable.kind, "signal")))
            .orderBy(desc(autotradeEventsTable.createdAt))
            .limit(1)
        : [];
      st = {
        entry: p.avgPrice,
        risk: Math.abs(p.avgPrice - ev.stopLoss),
        initialStop: ev.stopLoss,
        stop: ev.stopLoss,
        target: ev.takeProfit ?? null,
        best: p.avgPrice,
        side,
        symbol: ev.symbol ?? null,
        strategyId: ev.strategyId ?? null,
        lots: ev.lots ?? p.qty,
        openedAt: ev.createdAt,
        why: [sig?.message, ev.message].filter(Boolean).join(" | "),
        lastPrice: null,
        lastPl: null,
        trailed: false,
        firstSeenMs: nowMs,
        botOrderKey: eventKey(ev),
        basis: asBasis((ev.payload as { basis?: unknown } | null)?.basis),
      };
      claimed.add(st.botOrderKey!);
    } else if (owner === "bot") {
      // The bot's own order (its tag / id is on the opening order) but its record is missing.
      // One with its own broker stop is left alone. Otherwise it gets an emergency stop,
      // set at the broker when the broker shows none, and enforced by the bot.
      if (p.hasStop === true) return;
      const stop = roundPrice(emergencyStop(side, p.avgPrice));
      st = {
        entry: p.avgPrice,
        risk: Math.abs(p.avgPrice - stop),
        initialStop: stop,
        stop,
        target: null,
        best: p.avgPrice,
        side,
        symbol: insSymbol ?? ins?.name ?? null,
        strategyId: null,
        lots: p.qty,
        openedAt: new Date(),
        why: "The bot's own order (tagged at the broker) with no record: emergency stop",
        lastPrice: null,
        lastPl: null,
        trailed: false,
        adopted: true,
        firstSeenMs: nowMs,
        basis: unmatchedBasis("The bot's own order (tagged at the broker), but its order record is missing, so its lane can't be read. Protected with an emergency stop."),
      };
      await logEvent({
        accountId: acct.id,
        kind: "stop_adopted",
        symbol: st.symbol,
        side,
        stopLoss: stop,
        message: `${side === "buy" ? "Long" : "Short"} ${p.qty} ${st.symbol ?? p.tradableInstrumentId} @ ${p.avgPrice} is the bot's order but its record is missing and ${p.hasStop === false ? "it had NO stop at the broker" : "its broker stop couldn't be confirmed"}: emergency stop ${stop} (${process.env.AUTOTRADE_EMERGENCY_STOP_PCT || 1}% away) ${p.hasStop === false ? "set and " : ""}enforced by the bot`,
      });
    } else {
      // Opened by hand. The bot never closes it, never enforces a stop on it and never touches a stop
      // the owner set. It's tracked only for the journal and, with no broker stop, an alert (and, after
      // the grace period, one wide safety stop from the current price; see handleHandTrade).
      const ref = roundPrice(emergencyStop(side, p.avgPrice)); // journal R reference only, never enforced
      st = {
        entry: p.avgPrice,
        risk: Math.abs(p.avgPrice - ref),
        initialStop: ref,
        stop: ref,
        target: null,
        best: p.avgPrice,
        side,
        symbol: insSymbol ?? ins?.name ?? null,
        strategyId: null,
        lots: p.qty,
        openedAt: new Date(),
        why: "Opened by hand",
        lastPrice: null,
        lastPl: null,
        trailed: false,
        hand: true,
        firstSeenMs: nowMs,
        basis: handBasis(),
      };
      logger.info(`[autotrade] ${acct.label}: ${side} ${p.qty} ${st.symbol ?? p.tradableInstrumentId} @ ${p.avgPrice} opened by hand, the bot leaves it alone`);
      // Hand-trade cap: past the session's limit, a new hand position is closed at once.
      const now = new Date();
      const openMs = positionOpenMs(p.raw);
      const inWindow = openMs === null || openMs >= sessionWindowStart(now).getTime();
      // Only positions opened while the bot runs: one already open at a restart is left alone.
      const fresh = inWindow && (openMs !== null ? nowMs - openMs < 10 * 60_000 : process.uptime() > 180);
      // Off unless the owner switched the lockout on for this account (handLimit.ts).
      const lockLimit = handLockoutLimit((acct as { riskState?: unknown }).riskState);
      if (inWindow) {
        if (lockLimit !== null && handLockoutFor(acct.id, p.id, now, fresh, lockLimit)) {
          noteHandTrade(acct.id, p.id, now);
          const lim = handLimitStatus(acct.id, now, lockLimit);
          const until = new Date(lim.unlocksAt).toLocaleTimeString("en-US", { timeZone: "America/New_York", hour: "numeric", minute: "2-digit" });
          try {
            await client.closePosition(acct.brokerAccNum, p.id);
            st.why = "Opened by hand past the session limit: closed by the bot";
          } catch (err) {
            if (!alreadyClosed(err)) logger.warn(`[autotrade] ${acct.label}: hand lockout close failed for ${p.id}: ${err instanceof Error ? err.message : String(err)}`);
          }
          await logEvent({
            accountId: acct.id,
            kind: "hand_lockout",
            symbol: st.symbol,
            side,
            message: `${side === "buy" ? "Long" : "Short"} ${p.qty} ${st.symbol ?? p.tradableInstrumentId} opened by hand was closed: ${lockLimit} hand trades already used this ${lim.sessionLabel}. Locked out of hand trades until ${until} ET.`,
          });
        } else {
          noteHandTrade(acct.id, p.id, now);
        }
      }
    }
    trailState.set(key, st);
  }
  if (st.hand) return handleHandTrade(acct, client, p, st, ins);
  if (st.enforcing) return; // a market close is already on its way

  // Current price (the side the position would close at).
  let price = 0;
  if (ins) {
    const q = await client.getQuote(acct.brokerAccNum, ins);
    if (st.symbol) setLive(st.symbol, (q.bid + q.ask) / 2, "tradelocker");
    price = side === "buy" ? q.bid : q.ask;
    st.lastPrice = price;
  }
  st.lastPl = p.unrealizedPl;

  // 3. The bot's own stop: through it and still open → close at market now.
  if (stopBreached(side, price, st.stop)) {
    st.enforcing = true;
    try {
      await client.closePosition(acct.brokerAccNum, p.id);
      await logEvent({
        accountId: acct.id,
        strategyId: st.strategyId,
        kind: "stop_enforced",
        symbol: st.symbol,
        side,
        stopLoss: st.stop,
        message: `Price ${roundPrice(price)} is through the stop ${st.stop} and the position was still open (no broker stop fired): closed at market`,
      });
    } catch (err) {
      // The broker's own stop beat us to it: the position is already closed. Nothing to alarm about;
      // the next pass sees it gone and journals the close.
      if (alreadyClosed(err)) return;
      st.enforcing = false;
      await logEvent({
        accountId: acct.id,
        kind: "protect_failed",
        symbol: st.symbol,
        side,
        message: `Price ${roundPrice(price)} is through the stop ${st.stop} but closing at market FAILED: ${err instanceof Error ? err.message : String(err)}. Close it at the broker now.`,
      });
    }
    return;
  }

  // 2. The broker must hold a stop.
  if (p.hasStop === false) {
    try {
      await client.modifyPosition(acct.brokerAccNum, p.id, { stopLoss: st.stop, ...(st.target !== null ? { takeProfit: st.target } : {}) });
      await logEvent({
        accountId: acct.id,
        strategyId: st.strategyId,
        kind: "stop_set",
        symbol: st.symbol,
        side,
        stopLoss: st.stop,
        takeProfit: st.target,
        message: `The broker had NO stop on this ${side === "buy" ? "long" : "short"} @ ${p.avgPrice}: stop set at ${st.stop}${st.target !== null ? `, target ${st.target}` : ""}`,
      });
      stopAudit.delete(acct.id); // confirm on the next pass
    } catch (err) {
      // A position the broker won't put a stop on doesn't stay open.
      st.enforcing = true;
      await client.closePosition(acct.brokerAccNum, p.id).catch(() => (st!.enforcing = false));
      await logEvent({
        accountId: acct.id,
        kind: st.enforcing ? "stop_enforced" : "protect_failed",
        symbol: st.symbol,
        side,
        message: `The broker has no stop on this position and refused one (${err instanceof Error ? err.message : String(err)}): ${st.enforcing ? "closed at market" : "closing it FAILED, close it at the broker now"}`,
      });
      return;
    }
  }

  // 4. Trail profits; break-even once 20% of the way to the target. Hand-opened positions keep their emergency stop.
  st.best = side === "buy" ? Math.max(st.best, price || st.best) : Math.min(st.best, price || st.best);
  if (st.adopted || !price) return;
  // Small account mode: a tighter trail (break-even at +0.4R, 0.6R behind the best price) to keep what it gains.
  const smallTrail = !st.hand && (sprintOn((riskStateOf((acct as { riskState?: unknown }).riskState) as { sprint?: unknown }).sprint, acct.environment) || smallActive((riskStateOf((acct as { riskState?: unknown }).riskState) as { small?: unknown }).small, acct.lastCashBalance ?? acct.lastEquity));
  let next = trailStop(side, st.entry, st.risk, st.best, st.stop, st.target !== null ? Math.abs(st.target - st.entry) : null, smallTrail ? SMALL_TRAIL : undefined);
  // Aggressive: a closed 1H candle that engulfs the one before in the trade's direction
  // pulls the stop to just past its wick, so each strong hourly push locks in its gain.
  let engulfNote = "";
  if (ins && profileOf((acct as { riskProfile?: string }).riskProfile) === "aggressive") {
    const bars = await hourBars(acct, client, ins).catch(() => null);
    const c = bars ? engulfTrailStop(side, bars, st.openedAt.getTime(), st.risk, next ?? st.stop, price) : null;
    if (c !== null) {
      next = c;
      engulfNote = `; 1H engulfing candle: stop to its ${side === "buy" ? "low" : "high"}`;
    }
  }
  if (next === null) return;
  const stopLoss = roundPrice(next);
  // After rounding to the price step the "new" stop can equal the current one:
  // nothing to send (TradeLocker would reject it with "Nothing to change").
  if (stopLoss === roundPrice(st.stop)) return;
  const lockedR = ((side === "buy" ? 1 : -1) * (stopLoss - st.entry)) / st.risk;
  // The bot enforces the new stop even if the broker refuses the move.
  st.stop = stopLoss;
  st.trailed = true;
  try {
    await client.modifyPosition(acct.brokerAccNum, p.id, { stopLoss });
    await logEvent({
      accountId: acct.id,
      kind: "trail",
      symbol: st.symbol,
      side,
      stopLoss,
      message: `Trailing stop moved to ${stopLoss} (${lockedR >= 0 ? `locks +${lockedR.toFixed(2)}R` : `risk cut to ${(-lockedR).toFixed(2)}R`}; best ${roundPrice(st.best)}${engulfNote})`,
    });
  } catch (err) {
    // "Nothing to change": the broker already holds this stop. "No such position": it just closed.
    if (nothingToChange(err) || alreadyClosed(err)) return;
    await logEvent({
      accountId: acct.id,
      kind: "protect_failed",
      symbol: st.symbol,
      side,
      stopLoss,
      message: `The broker refused the stop move to ${stopLoss} (${err instanceof Error ? err.message : String(err)}); the bot is enforcing ${stopLoss} itself and will close at market if price reaches it`,
    });
  }
}

/**
 * Closed 1H candles per account and market, for the engulfing-candle trail. Fetched
 * once per hour per market (a couple of minutes after the hour, when the candle has
 * closed at the broker), not every 5-second pass.
 */
const hourBarCache = new Map<string, { hour: number; bars: Bar[] }>();
async function hourBars(acct: AutotradeAccount, client: TradeLockerClient, ins: TlInstrument): Promise<Bar[]> {
  const now = Date.now();
  const key = `${acct.id}:${ins.tradableInstrumentId}`;
  // The hour whose candle should be closed and published (2 minutes' grace after the hour).
  const hour = Math.floor((now - 120_000) / ENGULF_TRAIL.tfMs);
  const hit = hourBarCache.get(key);
  if (hit && hit.hour === hour) return hit.bars;
  const raw = await client.getBarsRange(acct.brokerAccNum, ins, "1H", ENGULF_TRAIL.tfMs, now - 12 * ENGULF_TRAIL.tfMs, now);
  const bars = closedBars(raw, ENGULF_TRAIL.tfMs, now).slice(-6);
  hourBarCache.set(key, { hour, bars });
  return bars;
}

const spreadSampleAt = new Map<string, number>();
const SPREAD_SAMPLE_MS = 2 * 60_000;

/** Every 2 minutes, one quote per market the account trades, recorded as that market's spread. */
async function sampleSpreads(acct: AutotradeAccount, client: TradeLockerClient, symbols: string[], now: Date): Promise<void> {
  if (now.getTime() - (spreadSampleAt.get(acct.id) ?? 0) < SPREAD_SAMPLE_MS) return;
  spreadSampleAt.set(acct.id, now.getTime());
  const weekOpen = fxWeekOpen(now);
  for (const raw of [...new Set(symbols)]) {
    const sym = canonicalSymbol(raw);
    if (!sym || (!weekOpen && !trades247(sym))) continue;
    const ins = await client.findCanonical(acct.brokerAccountId, acct.brokerAccNum, sym).catch(() => null);
    if (!ins) continue;
    const q = await client.getQuote(acct.brokerAccNum, ins).catch(() => null);
    if (q && q.ask > 0 && q.bid > 0) recordSpread(`${acct.id}:${sym}`, Math.max(0, q.ask - q.bid), now.getTime());
  }
}

const fillCheckAt = new Map<string, number>();
const FILL_CHECK_MS = 60_000;

/**
 * Replaces estimated closes with TradeLocker's real fills (ordersHistory): real
 * entry and exit, P&L from them, and the gap to the bot's estimate (slippage).
 * Trades whose P&L an old cash correction had padded get their real result and
 * the padding moves to its own "unmatched" line, so totals still match the cash.
 * Also flags a contract size that doesn't match the broker's P&L.
 */
async function reconcileFills(acct: AutotradeAccount, client: TradeLockerClient): Promise<void> {
  const nowMs = Date.now();
  if (nowMs - (fillCheckAt.get(acct.id) ?? 0) < FILL_CHECK_MS) return;
  fillCheckAt.set(acct.id, nowMs);
  const rows = (await db
    .select()
    .from(autotradeTradesTable)
    .where(and(eq(autotradeTradesTable.accountId, acct.id), gte(autotradeTradesTable.closedAt, new Date(nowMs - 48 * 3_600_000)), sql`(${autotradeTradesTable.meta}->>'fill') is null`, sql`coalesce(${autotradeTradesTable.meta}->>'unmatched', 'false') <> 'true'`))
    .orderBy(autotradeTradesTable.closedAt)
    .limit(20)) as AutotradeTrade[];
  if (!rows.length) return;
  const from = Math.min(...rows.map((r) => new Date(r.openedAt).getTime())) - 5 * 60_000;
  const history = await client.getOrdersHistory(acct.brokerAccountId, acct.brokerAccNum, { from, to: nowMs });
  let padding = 0;
  const padded: string[] = [];
  for (const t of rows) {
    const meta = (t.meta ?? {}) as Record<string, unknown>;
    const fills = fillsForPosition(history, t.positionId);
    if (!fills) {
      // Nothing in the history 30 minutes after the close: keep the estimate, stop asking.
      if (nowMs - new Date(t.closedAt).getTime() > 30 * 60_000) {
        await db.update(autotradeTradesTable).set({ meta: { ...meta, fill: "none" } } as any).where(eq(autotradeTradesTable.id, t.id));
      }
      continue;
    }
    if (!t.symbol) continue;
    const inst = await resolveInstrument(client, acct, t.symbol).catch(() => null);
    if (!inst) continue;
    const pnl = Number(fillPnl({ side: t.side, entry: fills.entry, exit: fills.exit, qty: fills.qty, contractSize: inst.contractSize, quoteToAccount: inst.quoteToAccount }).toFixed(2));
    const old = t.pnl;
    // An old cash correction padded this trade (estimated=false without real fills): the padding becomes its own line.
    if (!t.estimated && old !== null) {
      padding += old - pnl;
      padded.push(t.symbol);
    }
    const slip = t.exitPrice !== null ? fills.exit - t.exitPrice : null;
    const perUnit = typeof meta.brokerPerUnit === "number" ? meta.brokerPerUnit : null;
    const brokerScaled = perUnit !== null ? perUnit * (fills.exit - fills.entry) : null;
    const mismatch = contractMismatch(pnl, brokerScaled);
    await db
      .update(autotradeTradesTable)
      .set({
        entryPrice: fills.entry,
        exitPrice: fills.exit,
        pnl,
        estimated: false,
        meta: { ...meta, fill: { entry: fills.entry, exit: fills.exit, qty: fills.qty, botPnl: old, botExit: t.exitPrice, contractSize: inst.contractSize, brokerScaled } },
      } as any)
      .where(eq(autotradeTradesTable.id, t.id));
    const dir = /sell|short/i.test(t.side) ? -1 : 1;
    const slipNote = slip !== null && Math.abs(slip) > 0 ? `; exit ${dir * slip < 0 ? "worse" : "better"} than the bot assumed by ${Math.abs(slip).toPrecision(3)}` : "";
    await logEvent({
      accountId: acct.id,
      kind: "fill",
      symbol: t.symbol,
      side: t.side,
      message: `Real fills: entry ${fills.entry}, exit ${fills.exit}, ${fills.qty} lots: ${pnl >= 0 ? "+" : ""}${pnl.toFixed(2)} (bot had ${old === null ? "no figure" : `${old >= 0 ? "+" : ""}${old.toFixed(2)}`})${slipNote}`,
    });
    if (mismatch && brokerScaled !== null) {
      const implied = Math.abs(perUnit!) / (fills.qty * inst.quoteToAccount);
      await logEvent({
        accountId: acct.id,
        kind: "contract_check",
        symbol: t.symbol,
        message: `Contract size check: the bot sizes ${t.symbol} at ${inst.contractSize} per lot (${inst.contractSizeSource}), but the broker's P&L on this trade implies about ${implied.toPrecision(3)}. Sizing for ${t.symbol} may be off; check before it trades live.`,
      });
    }
  }
  if (padded.length && Math.abs(padding) >= 0.01) {
    await insertUnmatched(acct, Number(padding.toFixed(2)), `Cash moved this much more than the real fills of ${padded.join(", ")} explain (moved off those trades after real fills came in): fees, swaps, or trades the bot didn't record.`);
  }
}

/**
 * Clean-up (Dec 14): the first history scan built rows from fills TradeLocker
 * reported at price 0 (a SOLUSD short showed −57.00 on 0.1 lots). Every row that
 * scan wrote (no meta.v) is removed with its "Moved to …" offset line, and the
 * fixed scan rebuilds them (meta.v = 2).
 */
async function removeZeroPriceRows(acct: AutotradeAccount): Promise<void> {
  const old = (await db
    .select({ id: autotradeTradesTable.id })
    .from(autotradeTradesTable)
    .where(and(eq(autotradeTradesTable.accountId, acct.id), sql`(${autotradeTradesTable.meta}->>'notRecorded') = 'true'`, sql`coalesce(${autotradeTradesTable.meta}->>'v', '0') <> '4'`))) as Array<{ id: string }>;
  const offsets = (await db
    .select({ id: autotradeTradesTable.id })
    .from(autotradeTradesTable)
    .where(and(eq(autotradeTradesTable.accountId, acct.id), eq(autotradeTradesTable.side, "adjust"), sql`${autotradeTradesTable.why} like 'Moved to %'`, sql`coalesce(${autotradeTradesTable.meta}->>'v', '0') <> '4'`))) as Array<{ id: string }>;
  if (!old.length && !offsets.length) return;
  for (const r of [...old, ...offsets]) await db.delete(autotradeTradesTable).where(eq(autotradeTradesTable.id, r.id));
  await logEvent({ accountId: acct.id, kind: "settings", message: `Removed ${old.length} row${old.length === 1 ? "" : "s"} from the first history scan (some used fills reported at price 0); rebuilding them` });
}

/**
 * One-time clean-up (Dec 14): switching to real fills left unmatched lines that cancel
 * out (WICKBOT: −92.27, +91.47, +0.80 = 0.00). Removes that day's unmatched lines for
 * an account only when they add up to zero, so totals don't change.
 */
async function removeCancellingUnmatched(acct: AutotradeAccount): Promise<void> {
  const rows = (await db
    .select({ id: autotradeTradesTable.id, pnl: autotradeTradesTable.pnl })
    .from(autotradeTradesTable)
    .where(and(eq(autotradeTradesTable.accountId, acct.id), eq(autotradeTradesTable.side, "adjust"), gte(autotradeTradesTable.createdAt, new Date("2026-12-14T14:20:00Z")), lte(autotradeTradesTable.createdAt, new Date("2026-12-14T16:50:00Z"))))) as Array<{ id: string; pnl: number | null }>;
  if (rows.length < 2) return;
  const sum = rows.reduce((a, r) => a + (r.pnl ?? 0), 0);
  if (Math.abs(sum) >= 0.01) return;
  for (const r of rows) await db.delete(autotradeTradesTable).where(eq(autotradeTradesTable.id, r.id));
  await logEvent({ accountId: acct.id, kind: "settings", message: `Removed ${rows.length} unmatched lines from the switch to real fills; they added up to $0.00` });
}

const orphanCheckAt = new Map<string, number>();
const ORPHAN_CHECK_MS = 5 * 60_000;

/**
 * Closed positions in TradeLocker's history (last 48h) that the journal doesn't
 * have: trades opened by hand, or ones the bot lost track of (e.g. across a
 * restart). Each is journaled with its real fills and marked "not recorded by
 * the bot". The unmatched cash line they explain is reduced by the same amount,
 * so totals still match the cash.
 */
async function findUnrecordedTrades(acct: AutotradeAccount, client: TradeLockerClient): Promise<void> {
  const nowMs = Date.now();
  if (nowMs - (orphanCheckAt.get(acct.id) ?? 0) < ORPHAN_CHECK_MS) return;
  orphanCheckAt.set(acct.id, nowMs);
  await removeZeroPriceRows(acct);
  await removeCancellingUnmatched(acct);
  const history = await client.getOrdersHistory(acct.brokerAccountId, acct.brokerAccNum, { from: nowMs - 48 * 3_600_000, to: nowMs });
  // Closed at least 3 minutes ago (the bot journals its own closes first) and not open in the bot's tracking.
  const closed = closedPositions(history).filter((c) => c.closedAt !== null && nowMs - c.closedAt > 3 * 60_000 && !trailState.has(`${acct.id}:${c.positionId}`));
  if (!closed.length) return;
  const known = new Set(
    ((await db
      .select({ positionId: autotradeTradesTable.positionId })
      .from(autotradeTradesTable)
      .where(and(eq(autotradeTradesTable.accountId, acct.id), gte(autotradeTradesTable.closedAt, new Date(nowMs - 72 * 3_600_000))))) as Array<{ positionId: string }>).map((r) => r.positionId),
  );
  const missing = closed.filter((c) => !known.has(c.positionId));
  if (!missing.length) return;
  const instruments = await client.getInstruments(acct.brokerAccountId, acct.brokerAccNum);
  let total = 0;
  const names: string[] = [];
  for (const c of missing) {
    const ins = instruments.find((i) => i.tradableInstrumentId === c.tradableInstrumentId);
    const sym = ins ? canonicalSymbol(ins.name) : null;
    if (!sym) continue;
    const inst = await resolveInstrument(client, acct, sym).catch(() => null);
    if (!inst) continue;
    const pnl = Number(fillPnl({ side: c.side, entry: c.entry, exit: c.exit, qty: c.qty, contractSize: inst.contractSize, quoteToAccount: inst.quoteToAccount }).toFixed(2));
    const side = /sell|short/i.test(c.side) ? "sell" : "buy";
    // Was it the bot's own order? (Opened and stopped out before the bot's next look, e.g. a stop inside the spread.)
    const openIds = history.filter((o) => o.positionId === c.positionId && o.isOpen === true).map((o) => o.id);
    const [botOrder] = openIds.length
      ? ((await db
          .select({ strategyId: autotradeEventsTable.strategyId, message: autotradeEventsTable.message, entryPrice: autotradeEventsTable.entryPrice, stopLoss: autotradeEventsTable.stopLoss })
          .from(autotradeEventsTable)
          .where(and(eq(autotradeEventsTable.accountId, acct.id), eq(autotradeEventsTable.kind, "order_placed"), inArray(autotradeEventsTable.brokerOrderId, openIds)))
          .limit(1)) as Array<{ strategyId: string | null; message: string; entryPrice: number | null; stopLoss: number | null }>)
      : [];
    // Diagnostics: the raw orders behind this position, so a strange result can be traced.
    const raw = history
      .filter((o) => o.positionId === c.positionId)
      .map((o) => `${o.isOpen ? "open" : "close"} ${o.side} ${o.status} qty ${o.filledQty} @ ${o.avgPrice}`)
      .join(" | ");
    logger.info(`[autotrade] history scan ${acct.label} (${acct.environment}) ${sym} pos ${c.positionId}: entry ${c.entry} exit ${c.exit} qty ${c.qty} contract ${inst.contractSize} (${inst.contractSizeSource}) fx ${inst.quoteToAccount} → ${pnl}; orders: ${raw}`);
    // Sanity: a price move over 20% inside one trade isn't believable for these markets; don't journal it.
    if (c.entry > 0 && Math.abs(c.exit - c.entry) / c.entry > 0.2) {
      await logEvent({ accountId: acct.id, kind: "settings", symbol: sym, message: `History scan skipped ${sym} pos ${c.positionId}: entry ${c.entry} → exit ${c.exit} is not a believable move (check TradeLocker's history)` });
      continue;
    }
    await db
      .insert(autotradeTradesTable)
      .values({
        id: randomUUID(),
        accountId: acct.id,
        strategyId: botOrder?.strategyId ?? null,
        positionId: c.positionId,
        symbol: sym,
        side,
        lots: c.qty,
        entryPrice: c.entry,
        stopLoss: null,
        takeProfit: null,
        exitPrice: c.exit,
        // The planned stop distance, so the learning loop can score the trade in R.
        risk: botOrder?.entryPrice && botOrder?.stopLoss ? Math.abs(botOrder.entryPrice - botOrder.stopLoss) : null,
        pnl,
        currency: acct.currency,
        exitReason: botOrder ? "closed before the bot saw it" : "not recorded by the bot",
        estimated: false,
        why: botOrder
          ? `The bot's own order (${botOrder.message.slice(0, 300)}), opened and closed between the bot's checks, so it was never tracked. Found in TradeLocker's order history.`
          : "Found in TradeLocker's order history; the bot has no record of opening or closing it (opened by hand, or lost track of it).",
        meta: { fill: { entry: c.entry, exit: c.exit, qty: c.qty, contractSize: inst.contractSize }, notRecorded: true, manual: !botOrder, fastClose: !!botOrder, v: 4 },
        openedAt: new Date(c.openedAt ?? c.closedAt!),
        closedAt: new Date(c.closedAt!),
      } as any)
      .onConflictDoNothing();
    total += pnl;
    names.push(`${side === "sell" ? "short" : "long"} ${c.qty} ${sym} ${pnl >= 0 ? "+" : ""}${pnl.toFixed(2)}${botOrder ? " (bot order, closed before it was tracked)" : ""}`);
  }
  if (!names.length) return;
  await logEvent({ accountId: acct.id, kind: "settings", message: `Found ${names.length} trade${names.length === 1 ? "" : "s"} in TradeLocker's history the bot never recorded: ${names.join("; ")}` });
  // These explain part of an unmatched cash line already booked: take that much back out (never more than
  // the unmatched lines hold, same direction) so totals still match the cash.
  const [u] = (await db
    .select({ sum: sql<number>`coalesce(sum(${autotradeTradesTable.pnl}), 0)` })
    .from(autotradeTradesTable)
    .where(and(eq(autotradeTradesTable.accountId, acct.id), eq(autotradeTradesTable.side, "adjust"), gte(autotradeTradesTable.closedAt, new Date(nowMs - 72 * 3_600_000))))) as Array<{ sum: number }>;
  const open = Number(u?.sum ?? 0);
  const offset = Math.sign(open) === Math.sign(total) ? Math.sign(total) * Math.min(Math.abs(total), Math.abs(open)) : 0;
  if (Math.abs(offset) >= 0.01) await insertUnmatched(acct, -offset, `Moved to ${names.length} trade${names.length === 1 ? "" : "s"} found in TradeLocker's history`, new Date(), { v: 4 });
}

/** TradeLocker's answer when a position closed before our request arrived (its stop or target fired). */
export function alreadyClosed(err: unknown): boolean {
  return /no such position or order|position (?:not found|does not exist)|already closed/i.test(err instanceof Error ? err.message : String(err));
}

/** TradeLocker's answer when a stop/target change asks for what it already has. */
export function nothingToChange(err: unknown): boolean {
  return /nothing to change/i.test(err instanceof Error ? err.message : String(err));
}

/**
 * A tracked position is gone: write it to the journal. Exit is inferred: at
 * the stop or target when the last quote was at/through it, else the last
 * quote. P&L scales the last unrealized P&L to that exit price.
 */
async function journalClosedTrade(acct: AutotradeAccount, positionId: string, st: TrackedTrade): Promise<void> {
  const dir = st.side === "buy" ? 1 : -1;
  const last = st.lastPrice ?? st.entry;
  let exit = last;
  let reason = "closed";
  const near = st.risk * 0.25;
  // Hand trades: the bot doesn't know the owner's stop or target; the real fills replace this estimate.
  if (st.hand) {
    // exit stays the last price
  } else if (dir * (st.stop - last) >= -near) {
    exit = st.stop;
    reason = st.trailed ? (dir * (st.stop - st.entry) > 0 ? "trailing stop (profit)" : "trailing stop") : "stop";
  } else if (st.target !== null && dir * (last - st.target) >= -near) {
    exit = st.target;
    reason = "target";
  }
  let pnl: number | null = null;
  if (st.lastPl !== null && st.lastPrice !== null && Math.abs(st.lastPrice - st.entry) > st.risk * 0.02) {
    pnl = (st.lastPl * (exit - st.entry)) / (st.lastPrice - st.entry);
  } else if (st.lastPl !== null) pnl = st.lastPl;
  await db
    .insert(autotradeTradesTable)
    .values({
      id: randomUUID(),
      accountId: acct.id,
      strategyId: st.strategyId,
      positionId,
      symbol: st.symbol,
      side: st.side,
      lots: st.lots,
      entryPrice: st.entry,
      stopLoss: st.initialStop,
      takeProfit: st.target,
      exitPrice: exit,
      risk: st.risk,
      pnl: pnl === null ? null : Number(pnl.toFixed(2)),
      currency: acct.currency,
      exitReason: reason,
      estimated: true,
      why: (st.hand
        ? `Opened by hand; the bot left it alone${st.handStopTried ? " (it only added one safety stop when there was none)" : ""}.`
        : st.adopted
          ? `The bot's own order with no record; protected with an emergency stop. ${st.why}`
          : st.why
      ).slice(0, 2000),
      meta: {
        mfeR: (dir * (st.best - st.entry)) / st.risk,
        finalStop: st.stop,
        trailed: st.trailed,
        manual: !!st.hand,
        // The lane and stat card the bot entered on, kept with the closed trade.
        ...(st.basis ? { basis: st.basis } : {}),
        // Account money per 1.00 price move for this position, from the broker's own open P&L (checks the contract size later).
        brokerPerUnit: st.lastPl !== null && st.lastPrice !== null && Math.abs(st.lastPrice - st.entry) > st.risk * 0.02 ? st.lastPl / (st.lastPrice - st.entry) : null,
      },
      openedAt: st.openedAt,
      closedAt: new Date(),
    })
    .onConflictDoNothing();
  const r = (dir * (exit - st.entry)) / st.risk;
  await logEvent({
    accountId: acct.id,
    strategyId: st.strategyId,
    kind: "position_closed",
    symbol: st.symbol,
    side: st.side,
    message: `Closed ${st.side === "buy" ? "long" : "short"} ${st.symbol ?? ""} at ≈${roundPrice(exit)} (${reason}): ${r >= 0 ? "+" : ""}${r.toFixed(2)}R${pnl !== null ? `, ${pnl >= 0 ? "+" : ""}${pnl.toFixed(2)} ${acct.currency ?? ""} (estimate; the broker's real fill follows)` : ""}`,
  });
}

/** Month / week volume-profile levels (rangeProfile.ts): 35 days of hourly bars per market, refreshed hourly. */
const profileFetch = new Map<string, Promise<void>>();
async function ensureProfileBars(client: TradeLockerClient, acct: AutotradeAccount, ins: TlInstrument, symbol: string, nowMs: number): Promise<void> {
  if (nowMs - profileBarsNewest(symbol) < 2 * 3_600_000) return;
  const running = profileFetch.get(symbol);
  if (running) return running;
  const p = client
    .getBars(acct.brokerAccNum, ins, "1H", nowMs - 35 * 86_400_000, nowMs)
    .then((bars) => registerProfileBars(symbol, closedBars(bars, 3_600_000, nowMs)))
    .catch((err) => logger.debug(`[autotrade] profile bars ${symbol}: ${err instanceof Error ? err.message : String(err)}`))
    .finally(() => profileFetch.delete(symbol));
  profileFetch.set(symbol, p);
  return p;
}

async function tickStrategy(
  acct: AutotradeAccount,
  strat: AutotradeStrategy,
  rules: RiskRules,
  client: TradeLockerClient,
  ctx: { now: Date; equity: number; dayStartEquity: number; positions: TlPosition[]; tradesToday: number; sessionTrades?: number; session?: SessionName | null; placed?: Set<number>; freeMargin?: number | null; leverage?: number; auto?: AutoRiskPlan | null; small?: { drought: boolean; maxLots: number | null } | null; sprint?: { riskPct: number; note: string } | null; cash?: number | null },
): Promise<boolean> {
  const tfMs = timeframeMs(strat.timeframe);
  if (!tfMs) throw new Error(`Unknown timeframe "${strat.timeframe}" on ${strat.symbol}`);

  const inst = await resolveInstrument(client, acct, strat.symbol, strat.contractSize);
  const nowMs = ctx.now.getTime();
  const ev =
    strat.type === "mtf_pattern"
      ? await mtfEvaluator(client, acct, inst.ins, strat, nowMs)
      : strat.type === "orb_retest"
        ? { evaluate: (b: Bar[]) => evaluateOrbRetest(b, strat.symbol, orbParams(Number((strat.params as Record<string, unknown> | null)?.orbMinutes) || 15)), warmup: 60, window: 150 }
        : evaluatorFor(strat);
  await ensureProfileBars(client, acct, inst.ins, strat.symbol, nowMs);
  const bars = await client.getBars(acct.brokerAccNum, inst.ins, strat.timeframe, nowMs - (ev.window + 20) * tfMs * 2, nowMs);
  const closed = closedBars(bars, tfMs, nowMs).slice(-ev.window);
  // Keep the market's session levels (open / high / low / close of each Asia, London and New York session).
  if (strat.timeframe === "5m" || strat.timeframe === "15m") void recordSessionLevels(strat.symbol, strat.timeframe, tfMs, closed, nowMs).catch(() => undefined);
  const idea = ev.evaluate(closed);
  // The decision board: this chart's read (trend, candle, level), and the hourly / 4H charts.
  withProfileSymbol(strat.symbol, () => {
    if (strat.timeframe === "5m" || strat.timeframe === "15m" || strat.timeframe === "1H") noteChart(acct.id, strat.symbol, strat.timeframe as ChartTf, closed, nowMs);
    noteHigherCharts(acct.id, strat.symbol, profileSeries(strat.symbol).slice(-400), nowMs);
  });
  // Diagnostics for the pipeline card: when each lane last looked and what it saw.
  const newest = closed[closed.length - 1];
  laneChecks.set(strat.id, {
    at: nowMs,
    bars: closed.length,
    newestBarAt: newest ? newest.t : null,
    note: idea ? `setup: ${idea.side} (${idea.reason.slice(0, 120)})` : closed.length < ev.warmup ? `not enough bars (${closed.length}/${ev.warmup})` : "no setup on the latest closed bar",
  });
  if (!idea) {
    noteScan(strat.id, nowMs, closed.length < ev.warmup ? `loading charts (${closed.length}/${ev.warmup} bars)` : "scanning: no setup on the latest closed bar");
    return false;
  }
  // Entries only on TradeLocker's own prices; OANDA backup bars can sit a few points off.
  if (isBackup(bars) || (ev as { backup?: boolean }).backup) {
    laneChecks.set(strat.id, { ...laneChecks.get(strat.id)!, note: `setup seen on OANDA backup data while TradeLocker is paused; waiting for TradeLocker prices before entering (${idea.side})` });
    return false;
  }
  // Pattern lanes: one trade per HTF pattern, like the grading replay.
  if (strat.type === "mtf_pattern") {
    const key = `${strat.id}:${idea.reason.slice(0, 80)}`;
    if (playedTheses.has(key)) return false;
    playedTheses.set(key, nowMs);
    for (const [k, at] of playedTheses) if (nowMs - at > 7 * 86_400_000) playedTheses.delete(k);
  }
  if (strat.lastSignalBarTime !== null && idea.barTime <= strat.lastSignalBarTime) return false;

  // Record the bar first so a failure below never re-fires the same signal.
  await db
    .update(autotradeStrategiesTable)
    .set({ lastSignalBarTime: idea.barTime, updatedAt: new Date() })
    .where(eq(autotradeStrategiesTable.id, strat.id));

  const base = { accountId: acct.id, strategyId: strat.id, symbol: inst.symbol, side: idea.side };
  await logEvent({ ...base, kind: "signal", message: idea.reason, entryPrice: idea.referencePrice });

  // A lane switched on only by small account mode never trades once the mode is off (until re-graded).
  if (!ctx.sprint && /sprint setup:/.test(strat.stageReason ?? "")) {
    await logEvent({ ...base, kind: "risk_block", message: "Sprint is off: this lane was on for sprint trades only" });
    return false;
  }
  if (!ctx.small && !ctx.sprint && /small account mode: minimum lot/.test(strat.stageReason ?? "")) {
    await logEvent({ ...base, kind: "risk_block", message: "Small account mode is off: this lane was on for minimum-lot trades only" });
    return false;
  }

  // Ignore signals from bars that closed more than one bar ago (e.g. right
  // after a restart or a broker outage). Chasing an old signal is how bots
  // buy tops.
  const barClose = idea.barTime + tfMs;
  if (nowMs - barClose > tfMs) {
    await logEvent({ ...base, kind: "risk_block", message: "Signal is stale (bar closed over one bar ago); skipped" });
    return false;
  }

  // Outside the New York / Asia sessions: suggest, don't trade, unless this
  // lane's backtest wins at least 90% of the time.
  if (ctx.session === null) {
    const winRate = Number((strat.stats as { winRate?: number } | null)?.winRate ?? 0);
    if (!(winRate >= OFF_SESSION_MIN_WINRATE)) {
      const stop = idea.side === "buy" ? idea.referencePrice - idea.stopDistance : idea.referencePrice + idea.stopDistance;
      const tgtDist = idea.targetDistance ?? idea.stopDistance * strat.rewardRiskRatio;
      const target = idea.side === "buy" ? idea.referencePrice + tgtDist : idea.referencePrice - tgtDist;
      const d = (n: number) => Number(n.toPrecision(7));
      await logEvent({
        ...base,
        kind: "suggestion",
        message: `Off-session suggestion (${strat.playbook ?? strat.type} ${strat.timeframe}, backtest ${Math.round(winRate * 100)}% wins; needs ${OFF_SESSION_MIN_WINRATE * 100}% to auto-trade outside NY/Asia): ${idea.side.toUpperCase()} ~${d(idea.referencePrice)}, stop ${d(stop)}, target ${d(target)}. ${idea.reason}`,
        entryPrice: idea.referencePrice,
        stopLoss: d(stop),
        takeProfit: d(target),
      });
      return false;
    }
  }

  // No trades-per-session cap (owner, Dec 16): scalping lanes may need many entries; the daily loss limit guards the downside.

  // Desk bus: never against another bot's position on the same market, and one bet per market.
  const desk = deskCheck({ bot: "genesisfx", accountId: acct.id, live: acct.environment === "live", symbol: inst.symbol, dir: idea.side === "buy" ? "long" : "short" });
  if (!desk.ok) {
    await logEvent({ ...base, kind: "risk_block", message: desk.reason });
    return false;
  }

  // Count orders placed earlier in this same pass too: the broker may not list the fill yet.
  const onSymbol = ctx.positions.filter((p) => p.tradableInstrumentId === inst.ins.tradableInstrumentId).length + (ctx.placed?.has(inst.ins.tradableInstrumentId) ? 1 : 0);
  // Weekly goal multiplier: >1 only after you approve a request; 0.5 once the goal is met.
  const goalMult = goalMultiplier(acct.id);
  const riskPct = Math.min(effectiveRiskPct(acct, strat, ctx.equity) * goalMult, RISK_LIMITS.maxRiskPerTradePct);
  // Demo: minimum-lot lane tests may run beside each other (up to DEMO_TEST_MAX_OPEN); full-size
  // trades still respect the account's own open-trade limit, checked after the entry checks.
  const demoAcct = acct.environment !== "live";
  const verdict = checkEntry(
    { ...rules, riskPerTradePct: riskPct, maxOpenPositions: ctx.sprint ? SPRINT.maxOpen : demoAcct ? Math.max(rules.maxOpenPositions, DEMO_TEST_MAX_OPEN) : ctx.small ? Math.max(rules.maxOpenPositions, SMALL_ACCOUNT.maxOpen) : rules.maxOpenPositions },
    {
      equity: ctx.equity,
      dayStartEquity: ctx.dayStartEquity,
      openPositions: ctx.positions.length,
      openPositionsOnSymbol: onSymbol,
      tradesToday: ctx.tradesToday,
      halted: !!acct.haltedReason,
    },
    ctx.now,
    // Hours come from the NY / Asia sessions above, not the account's old UTC window.
    { trades247: trades247(inst.symbol), ignoreHours: true },
  );
  if (!verdict.ok) {
    await logEvent({ ...base, kind: "risk_block", message: verdict.reason });
    return false;
  }

  // Confluences: 20/50/100 SMA stack (15m–1D), volume overall, order flow,
  // fixed-range volume profile, relative volume, session. Each is read live,
  // but only the ones this lane's backtest PROVED (trades with it beat trades
  // against it) can block; the rest are noted on the order.
  const smaCfg = smaSettings(strat.params);
  let smaInfo: TradePlan["sma"] = null;
  let smaLive: boolean | null = null;
  if (smaCfg.enabled) {
    const conf = await smaConfluenceLive(client, acct, inst.ins, nowMs);
    const v = smaGate(conf, idea.side, smaCfg.minScore);
    smaInfo = {
      score: conf.score,
      verdict: v.reason,
      states: conf.states.map((st) => ({ tf: st.tf, label: st.label, sma20: st.sma20, sma50: st.sma50, sma100: st.sma100 })),
    };
    smaLive = conf.coverage < 0.3 ? null : v.ok;
  }
  const vol = volumeConfluence(closed, idea.side);
  const prof = RISK_PROFILES[profileOf((acct as { riskProfile?: string }).riskProfile)];
  // The checks every futures bot shares (entryChecks.ts): aggressive's lane gate, proven
  // confluences, mixed lanes, the 1H trend, chart patterns and the setup-edge equation.
  const fromDemo = acct.environment === "live" && (strat.stats as { approvedLive?: { by?: string } | null } | null)?.approvedLive?.by === "demo";
  const ec = await entryChecks({
    symbol: inst.symbol,
    side: idea.side,
    bars: closed,
    tfMs,
    nowMs,
    trendKey: `tl:${acct.id}:${inst.ins.tradableInstrumentId}`,
    fetch1h: (from, to) => client.getBarsRange(acct.brokerAccNum, inst.ins, "1H", 3_600_000, from, to),
    lane: strat,
    profile: prof,
    rr: (idea.targetDistance ?? idea.stopDistance * strat.rewardRiskRatio) / idea.stopDistance,
    sma: smaLive,
    inSession: ctx.session !== null,
    // A with-trend 1:2 setup that misses aggressive's gate trades at the minimum lot (STARTER).
    allowStarter: true,
    // Demo tests every lane grading switched on: one outside aggressive's list trades at the minimum lot.
    demoTest: acct.environment !== "live" && !ctx.sprint,
    // LIVE: a lane demo proved is added to what live trades, the same setups demo took.
    demoProven: fromDemo,
    small: ctx.small ? { drought: ctx.small.drought } : null,
    sprint: !!ctx.sprint,
  });
  if (!ec.ok) {
    await logEvent({ ...base, kind: "risk_block", message: ec.reason });
    return false;
  }
  if (demoAcct && !ec.starter && ctx.positions.length >= rules.maxOpenPositions) {
    await logEvent({ ...base, kind: "risk_block", message: `Max open positions (${rules.maxOpenPositions}) reached` });
    return false;
  }
  const edge = ec.edge;
  const cg = { note: ec.notes.confluence };

  // Market-context agents: veto, or scale the size down.
  let sizeMultiplier = 1;
  let contextNote = "";
  let planCtx: { snap: ContextSnapshot; view: SymbolView; sizeNote: string } | null = null;
  if (strat.useMarketContext) {
    const snap = await ensureFreshContext({ client, acct });
    const inputs = inputsAt(snap, nowMs);
    const hard = intermarketVeto(inst.symbol, idea.side, inputs.intermarket);
    if (hard) {
      await logEvent({ ...base, kind: "risk_block", message: hard });
      return false;
    }
    const cv = contextVerdict(symbolView(inst.symbol, inputs), idea.side, blackoutAt(nowMs, snap.events, inst.symbol));
    if (!cv.ok) {
      await logEvent({ ...base, kind: "risk_block", message: cv.reason });
      return false;
    }
    // Aggressive waits for a setup the market context fully backs, instead of taking it smaller.
    // (A starter trade is already the minimum lot: partial backing doesn't stop it.)
    if (prof.requireFullContext && cv.sizeMultiplier < 1 && !ec.starter && !ec.small && !ec.sprint) {
      await logEvent({ ...base, kind: "risk_block", message: `Aggressive takes full-conviction setups only; market context only partly agrees (${cv.reason})` });
      return false;
    }
    sizeMultiplier = cv.sizeMultiplier;
    contextNote = ` (${cv.reason})`;
    planCtx = { snap, view: symbolView(inst.symbol, inputs), sizeNote: cv.reason };
  }

  const quote = await client.getQuote(acct.brokerAccNum, inst.ins);
  setLive(inst.symbol, (quote.bid + quote.ask) / 2, "tradelocker");
  const entry = idea.side === "buy" ? quote.ask : quote.bid;
  const targetDistance = idea.targetDistance ?? idea.stopDistance * strat.rewardRiskRatio;
  const { stopLoss, takeProfit } = bracketPrices(idea.side, entry, idea.stopDistance, targetDistance / idea.stopDistance);
  const auto = ctx.auto ?? null;
  const spread = Math.max(0, quote.ask - quote.bid);
  // Gold and NAS100 need a minimum cash balance, engine on or off.
  const minCash = marketMinCheck(inst.symbol, ctx.equity);
  if (!minCash.ok) {
    await logEvent({ ...base, kind: "risk_block", message: minCash.reason, entryPrice: entry, stopLoss, takeProfit });
    return false;
  }
  if (auto?.block) {
    await logEvent({ ...base, kind: "risk_block", message: auto.block, entryPrice: entry, stopLoss, takeProfit });
    return false;
  }
  // A stop inside (or near) the spread gets hit on entry (Dec 14: two SOLUSD shorts with a 0.16 stop
  // and a ~0.4 spread each lost 0.57). Checked with auto risk on or off.
  const sc = spreadCheck(spread, idea.stopDistance);
  if (!sc.ok) {
    await logEvent({ ...base, kind: "risk_block", message: sc.reason, entryPrice: entry, stopLoss, takeProfit });
    return false;
  }
  // Spread well above this market's normal (or the daily rollover): wait for it to settle.
  const spreadKey = `${acct.id}:${inst.symbol}`;
  const ws = wideSpreadCheck({ key: spreadKey, symbol: inst.symbol, spread, crypto: trades247(inst.symbol), now: ctx.now });
  recordSpread(spreadKey, spread);
  if (!ws.ok) {
    await logEvent({ ...base, kind: "risk_block", message: ws.reason, entryPrice: entry, stopLoss, takeProfit });
    return false;
  }
  // Scalps: stricter spread rules (spread ≤ 10% of the stop, ≤ 1.3× normal, ≥ 1R after costs).
  if (strat.type === "scalp") {
    const ss = scalpSpreadCheck({ spread, stopDistance: idea.stopDistance, targetDistance, normalSpread: normalSpread(spreadKey), live: true });
    if (!ss.ok) {
      await logEvent({ ...base, kind: "risk_block", message: ss.reason, entryPrice: entry, stopLoss, takeProfit });
      return false;
    }
  }
  const floored = floorRisk(riskPct * sizeMultiplier, (acct as { riskProfile?: string }).riskProfile, RISK_LIMITS.maxRiskPerTradePct, accountCustom(acct).riskPct);
  // Auto risk: never above the engine's %, still scaled down by the market context (never up by goals or profile floors).
  // Auto risk also sizes by the setup edge: half size at the profile's bar, full from +0.6,
  // never above half the Kelly fraction the win odds justify (autoRisk.ts edgeSizing).
  const es = auto ? edgeSizing(edge, (idea.targetDistance ?? idea.stopDistance * strat.rewardRiskRatio) / idea.stopDistance, prof.edge.minE) : null;
  // The edge sets the size (entryChecks edgeScale: half size at the hard floor, full at the profile's bar);
  // auto risk also caps it at half the Kelly fraction the win odds justify.
  const finalRiskPct = auto && es ? Math.min(floored, auto.riskPct * Math.min(1, sizeMultiplier) * ec.edgeScale, es.kellyCapPct) : floored * ec.edgeScale;
  // Starter size (riskProfile.ts STARTER): the broker's minimum lot, only if that risks at most
  // STARTER.maxRiskOfCash of cash at the stop; otherwise skipped.
  const smallCash = ctx.cash && ctx.cash > 0 ? ctx.cash : ctx.equity;
  const riskSized = ec.sprint && ctx.sprint
    ? (() => {
        const sz = sizePosition({
          equity: ctx.equity,
          riskPerTradePct: ctx.sprint.riskPct * ec.edgeScale,
          stopDistance: costedStop(idea.stopDistance, spread),
          contractSize: inst.contractSize,
          quoteToAccount: inst.quoteToAccount,
          maxLotsPerOrder: rules.maxLotsPerOrder,
          minLot: inst.minLot,
          lotStep: inst.lotStep,
          minLotMaxRiskOfEquity: ctx.sprint.riskPct / 100,
        });
        return sz.ok ? { ...sz, note: `${ctx.sprint.note}; risks ${sz.riskAmount.toFixed(2)}` } : sz;
      })()
    : ec.small
    ? smallLots({
        minLot: inst.minLot ?? 0.01,
        lotStep: inst.lotStep ?? 0.01,
        maxLots: ctx.small?.maxLots ?? null,
        // Money lost at the stop per 1.00 lot, spread and slippage included.
        riskPerLot: costedStop(idea.stopDistance, spread) * inst.contractSize * (inst.quoteToAccount ?? 1),
        cash: smallCash,
      })
    : ec.starter
    ? starterSizing(
        sizePosition({
          equity: ctx.equity,
          riskPerTradePct: 0,
          stopDistance: auto ? costedStop(idea.stopDistance, spread) : idea.stopDistance,
          contractSize: inst.contractSize,
          quoteToAccount: inst.quoteToAccount,
          maxLotsPerOrder: rules.maxLotsPerOrder,
          minLot: inst.minLot,
          lotStep: inst.lotStep,
          minLotMaxRiskOfEquity: STARTER.maxRiskOfCash,
        }),
        ctx.equity,
        acct.environment !== "live" ? "demo test of a lane" : fromDemo ? "lane added from demo" : "with-trend 1:2 lane",
      )
    : sizePosition({
    equity: ctx.equity,
    riskPerTradePct: finalRiskPct,
    // Auto risk counts spread and expected slippage as part of the loss, so a stop-out costs what was planned.
    stopDistance: auto ? costedStop(idea.stopDistance, spread) : idea.stopDistance,
    contractSize: inst.contractSize,
    quoteToAccount: inst.quoteToAccount,
    maxLotsPerOrder: rules.maxLotsPerOrder,
    minLot: inst.minLot,
    lotStep: inst.lotStep,
    // A small account still takes the setup at the minimum lot, up to 6% of cash at the stop.
    minLotMaxRiskOfEquity: 0.06,
  });
  if (riskSized.ok && riskSized.note) contextNote += ` (${riskSized.note})`;
  if (!riskSized.ok) {
    await logEvent({ ...base, kind: "risk_block", message: riskSized.reason, entryPrice: entry, stopLoss, takeProfit });
    return false;
  }
  // Risk comes from cash; free margin (trade credit included, 1:500 by default) only caps the size.
  const marginCap = marginCapLots({ freeMargin: ctx.freeMargin ?? null, price: entry, contractSize: inst.contractSize, quoteToAccount: inst.quoteToAccount, leverage: ctx.leverage ?? DEFAULT_LEVERAGE, lotStep: inst.lotStep, use: auto ? AUTO_LIMITS.marginUse : undefined });
  const sizing = applyMarginCap(riskSized, marginCap, inst.minLot);
  if (!sizing.ok) {
    await logEvent({ ...base, kind: "risk_block", message: sizing.reason, entryPrice: entry, stopLoss, takeProfit });
    return false;
  }
  if (sizing.note) contextNote += ` (${sizing.note})`;
  if (auto) contextNote += ` (${auto.note})`;

  const digits = priceDigits(entry);
  const sl = Number(stopLoss.toFixed(digits));
  const tp = Number(takeProfit.toFixed(digits));
  const plan = await buildTradePlan({
    acct,
    strat,
    symbol: inst.symbol,
    side: idea.side,
    lots: sizing.lots,
    currency: inst.accountCurrency,
    entry,
    stopLoss: sl,
    takeProfit: tp,
    equity: ctx.equity,
    riskAmount: sizing.riskAmount,
    reason: idea.reason,
    sma: smaInfo,
    bars: closed,
    planCtx,
    nowMs,
  });
  const placeNow = async (extraNote = ""): Promise<boolean> => {
    try {
      // The lane's stat card as it stood when the bot decided (tradeBasis.ts): stamped on the order, shown on the open trade.
      const basis = strategyBasis(strat, idea.reason);
      const { orderId, response } = await client.placeMarketBracket(
        acct.brokerAccountId,
        acct.brokerAccNum,
        inst.ins,
        idea.side,
        sizing.lots,
        sl,
        tp,
        `wick-${strat.id.slice(0, 8)}`,
      );
      await logEvent({
        ...base,
        kind: "order_placed",
        lots: sizing.lots,
        entryPrice: entry,
        stopLoss: sl,
        takeProfit: tp,
        brokerOrderId: orderId,
        message:
          `${idea.side.toUpperCase()} ${sizing.lots} ${inst.symbol} @ ~${entry}, risking ~${sizing.riskAmount.toFixed(2)} ${inst.accountCurrency}` +
          contextNote +
          `; ${vol.note}; ${cg.note}; ${edge.note}; edge size ${Math.round(ec.edgeScale * 100)}%${es ? `, half-Kelly cap ${es.kellyCapPct.toFixed(1)}%` : ""}${desk.note ? `; ${desk.note}` : ""}${extraNote}`,
        payload: { order: response, plan, basis } as any,
      }, plan);
      ctx.placed?.add(inst.ins.tradableInstrumentId);
      // Copy trading: followers get this trade now, in parallel, each sized by its own rules.
      void copyTradeLockerEntry(acct, { symbol: inst.symbol, side: idea.side, entry, stop: sl, target: tp, at: Date.now(), orderId, basis }).catch((err) =>
        logger.warn(`[copy] ${acct.label}: ${err instanceof Error ? err.message : String(err)}`),
      );
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await logEvent({ ...base, kind: "order_failed", lots: sizing.lots, entryPrice: entry, stopLoss: sl, takeProfit: tp, message, payload: { plan } as any }, plan);
      return false;
    }
  };

  // LIVE + a proven lane that wins less than 40% of the time: ask a human first (tradeApprovals.ts).
  // The equation passed, but most single trades on this lane lose. Demo just takes it (testing).
  const laneStats = strat.stats as { winRate?: number; avgR?: number } | null;
  if (needsHuman(acct.environment === "live", laneStats?.winRate)) {
    const snapshot = await approvalChart(closed, { symbol: inst.symbol, side: idea.side, entry, stop: sl, target: tp, lane: strategyBasis(strat).title, tfLabel: strat.timeframe, why: idea.reason }).catch(() => null);
    const req = requestApproval(
      `${strat.id}:${idea.barTime}`,
      {
        bot: "genesisfx",
        accountId: acct.id,
        accountLabel: acct.label,
        symbol: inst.symbol,
        side: idea.side,
        size: sizing.lots,
        entry,
        stop: sl,
        target: tp,
        riskAmount: sizing.riskAmount,
        currency: inst.accountCurrency,
        lane: strategyBasis(strat).title,
        laneWinRate: laneStats!.winRate!,
        laneAvgR: laneStats?.avgR ?? null,
        edgeP: edge.p,
        edgeEv: edge.ev,
        why: idea.reason,
        expiresAt: Date.now() + waitFor(tfMs),
      },
      async () => {
        const q = await client.getQuote(acct.brokerAccNum, inst.ins);
        const px = idea.side === "buy" ? q.ask : q.bid;
        const stale = staleReason({ side: idea.side, entry, stop: sl, target: tp }, px);
        if (stale) throw new Error(`Not placed: ${stale}`);
        const open = await client.getPositions(acct.brokerAccountId, acct.brokerAccNum, { fresh: true }).catch(() => [] as TlPosition[]);
        if (open.some((p) => p.tradableInstrumentId === inst.ins.tradableInstrumentId)) throw new Error(`Not placed: a ${inst.symbol} position is already open`);
        const ok = await placeNow("; approved by you");
        if (!ok) throw new Error("The broker rejected the order (see the bot log)");
        return `Placed ${idea.side.toUpperCase()} ${sizing.lots} ${inst.symbol} @ ~${px}`;
      },
      snapshot,
    );
    if (req) {
      await logEvent({ ...base, kind: "suggestion", entryPrice: entry, stopLoss: sl, takeProfit: tp, lots: sizing.lots, message: `Waiting for your approval (LIVE): ${laneStats!.winRate! < 1 ? Math.round(laneStats!.winRate! * 100) : "?"}% win-rate lane; ${edge.note}. Expires in ${Math.round(waitFor(tfMs) / 60_000)} min.` });
    }
    return false;
  }
  return placeNow();
}

/** Demo: most minimum-lot lane tests open at once (still one per market). */
const DEMO_TEST_MAX_OPEN = 8;

/** Starter trades: the minimum lot, with a note saying so; the reason in starter terms when it risks too much. */
function starterSizing(sz: ReturnType<typeof sizePosition>, equity: number, what: string): ReturnType<typeof sizePosition> {
  if (!sz.ok) {
    return { ok: false, reason: `Starter size skipped: ${sz.reason.replace(/, over the .* budget$/, "")}, over ${STARTER.maxRiskOfCash * 100}% of cash (${(equity * STARTER.maxRiskOfCash).toFixed(2)})` };
  }
  return { ...sz, note: `starter size: minimum lot, risks ${sz.riskAmount.toFixed(2)} (${equity > 0 ? ((sz.riskAmount / equity) * 100).toFixed(1) : "?"}% of cash); ${what} outside aggressive's best-setups list` };
}

const STRATEGY_LABELS: Record<string, string> = {
  ema_cross: "EMA cross",
  smc_confluence: "Support/resistance + fair value gap + RSI confluence",
  candle_confluence: "Candlestick pattern at a key level, confirmed",
  scalp: "Trend pullback scalp (5m, busiest hours)",
  trend_pullback: "Trend pullback for 1:2, every session",
  sma_entry: "Entry agent: pullback to the 20 / 50 SMA, or a rejection from it, in the trend",
  sma_bounce: "SMA bounce or rejection: 20 SMA (15m) 2R, 50 SMA (1H) 3R, 100 SMA (4H, the last line of defense) 4R",
  session_retest: "Session level break & retest: Asia / London / New York highs, lows, opens and closes",
  level_reversal: "Asia key-level reversal (the owner's own setup)",
  key_reversal: "Key-level reversal, any session: a 1.5 ATR move into a key level that closes back off it",
  gap_fill: "Opening gap fill: the gap fails, back to the prior close",
  liquidity_grab: "Liquidity grab: a long wick runs the stops past a swing high/low and closes back inside",
  gap_go: "Gap & go: the opening gap holds and breaks out",
};

/** Nearest support/resistance zones (2+ touches) around a price, from the strategy's bars. */
function nearbyLevels(bars: Bar[], price: number): { support: number[]; resistance: number[] } {
  const a = atr(bars, 14).at(-1);
  if (!a || !Number.isFinite(a)) return { support: [], resistance: [] };
  const zones = srZones(swingPivots(bars, 3), a * 0.5).filter((z) => z.touches >= 2);
  return {
    support: zones.filter((z) => z.mid < price).map((z) => z.mid).sort((x, y) => y - x).slice(0, 2),
    resistance: zones.filter((z) => z.mid > price).map((z) => z.mid).sort((x, y) => x - y).slice(0, 2),
  };
}

/** Everything the order email needs. Never throws: a missing piece just drops out. */
async function buildTradePlan(x: {
  acct: AutotradeAccount;
  strat: AutotradeStrategy;
  symbol: CanonSymbol;
  side: "buy" | "sell";
  lots: number;
  currency: string;
  entry: number;
  stopLoss: number;
  takeProfit: number;
  equity: number;
  riskAmount: number;
  reason: string;
  sma: TradePlan["sma"];
  bars: Bar[];
  planCtx: { snap: ContextSnapshot; view: SymbolView; sizeNote: string } | null;
  nowMs: number;
}): Promise<TradePlan> {
  let context: PlanContext | null = null;
  if (x.planCtx) {
    const { snap, view, sizeNote } = x.planCtx;
    let analyst: PlanContext["analyst"] = null;
    try {
      const report = await currentAnalystReport();
      const v = report?.symbols[x.symbol];
      if (report && v) {
        analyst = { at: report.at, regime: report.regime, bias: v.bias, confidence: v.confidence, rationale: v.rationale, keyLevels: v.keyLevels, plan: v.plan };
      }
    } catch {
      analyst = null;
    }
    const next = snap.events.filter((e) => e.at > x.nowMs).sort((a, b) => a.at - b.at)[0];
    context = {
      bias: view.bias,
      confidence: view.confidence,
      drivers: view.drivers,
      sizeNote,
      intermarket: snap.intermarket,
      relationships: snap.relationships.map((r) => ({ label: r.label, status: r.status })),
      analyst,
      nextEvent: next ? { name: next.name, at: next.at } : null,
    };
  }
  let levels: TradePlan["levels"];
  try {
    levels = nearbyLevels(x.bars, x.entry);
  } catch {
    levels = undefined;
  }
  return {
    account: x.acct.label,
    live: x.acct.environment === "live",
    symbol: x.symbol,
    side: x.side,
    lots: x.lots,
    currency: x.currency,
    entry: x.entry,
    stopLoss: x.stopLoss,
    takeProfit: x.takeProfit,
    equity: x.equity,
    riskAmount: x.riskAmount,
    strategy: { label: STRATEGY_LABELS[x.strat.type] ?? x.strat.type, timeframe: x.strat.timeframe, reason: x.reason },
    levels,
    context,
    sma: x.sma,
  };
}

// ── SMA confluence: broker bars per timeframe, cached ───────────────────────

const smaBarCache = new Map<string, { at: number; bars: Bar[] }>();

async function smaConfluenceLive(client: TradeLockerClient, acct: AutotradeAccount, ins: TlInstrument, nowMs: number) {
  const states = await Promise.all(
    SMA_TFS.map(async (tf) => {
      const len = SMA_TF_MS[tf];
      const key = `${acct.id}:${ins.tradableInstrumentId}:${tf}`;
      const hit = smaBarCache.get(key);
      // Refresh at most every half bar (2 min … 2 h).
      const ttl = Math.min(7_200_000, Math.max(120_000, len / 2));
      let bars = hit && nowMs - hit.at < ttl ? hit.bars : null;
      if (!bars) {
        try {
          // 100-bar SMA + room for weekends/holidays on the daily.
          bars = await client.getBars(acct.brokerAccNum, ins, tf, nowMs - (tf === "1D" ? 170 : 115) * len, nowMs);
          smaBarCache.set(key, { at: nowMs, bars });
        } catch {
          bars = hit?.bars ?? [];
        }
      }
      return maStateAt(maSeries(tf, bars), nowMs);
    }),
  );
  return maConfluence(states);
}

/**
 * Decimal places for SL/TP. Based on price magnitude, NOT on how many digits
 * the quote happened to print: a 1.08 ask must not round a 1.0782 stop to 1.08.
 * ~1.x FX → 5, JPY pairs / oil (10–999) → 3, gold / indices (1000+) → 2.
 */
export function priceDigits(price: number): number {
  if (price >= 1000) return 2;
  if (price >= 10) return 3;
  return 5;
}


// ── Demo starter ─────────────────────────────────────────────────────────────

/**
 * Once per demo account: turn the bot on and start the strategy pipeline,
 * which grades the built-in playbooks and enables the ones with an edge.
 * Marked with a "starter" event so turning the bot off later sticks. Never
 * touches live accounts.
 */
export async function ensureDemoStarters(): Promise<void> {
  const demos = ((await db.select().from(autotradeAccountsTable).where(eq(autotradeAccountsTable.environment, "demo"))) as AutotradeAccount[]).filter((a) => !isTradovate(a));
  for (const acct of demos) {
    const [done] = await db
      .select({ id: autotradeEventsTable.id })
      .from(autotradeEventsTable)
      .where(and(eq(autotradeEventsTable.accountId, acct.id), eq(autotradeEventsTable.kind, "starter")))
      .limit(1);
    if (done) continue;
    await db.update(autotradeAccountsTable).set({ enabled: true, updatedAt: new Date() }).where(eq(autotradeAccountsTable.id, acct.id));
    const msg = "Demo started: bot on. The strategy pipeline is grading its playbooks on every symbol and will trade the ones with an edge.";
    await logEvent({ accountId: acct.id, kind: "starter", message: msg });
    regradeSoon({ ...acct, enabled: true });
  }
}

// ── Fast position pass + breakouts ──────────────────────────────────────────

const FAST_MS = Math.max(2_000, Number(process.env.AUTOTRADE_FAST_MS) || 5_000);
let fastRunning = false;
/** Latest breakouts seen on the live stream, newest first. */
export const breakouts: Breakout[] = [];

/** Last protection pass per account (accounts the main tick doesn't visit). */
const lastProtect = new Map<string, number>();
const IDLE_PROTECT_MS = 30_000;

/**
 * Every few seconds: protect open positions on every GenesisFX account (skipped
 * while the main tick runs). Accounts with tracked positions go every pass;
 * the rest (bot off, halted, or the other demo/live mode, which the main tick
 * skips) are checked every 30 seconds so nothing opened there goes unwatched.
 */
async function fastPositionPass(): Promise<void> {
  if (fastRunning || running) return;
  fastRunning = true;
  try {
    const accts = (await db.select().from(autotradeAccountsTable)) as AutotradeAccount[];
    for (const a of accts) {
      if (isTradovate(a) || !a.brokerAccountId || !a.brokerAccNum) continue;
      const tracked = [...trailState.keys()].some((k) => k.startsWith(`${a.id}:`));
      if (!tracked && Date.now() - (lastProtect.get(a.id) ?? 0) < IDLE_PROTECT_MS) continue;
      lastProtect.set(a.id, Date.now());
      await trailOpenPositions(a, clientFor(a)).catch((err) => logger.debug(`[autotrade] fast pass ${a.label}: ${err instanceof Error ? err.message : String(err)}`));
    }
  } finally {
    fastRunning = false;
  }
}

// ── Scheduler ────────────────────────────────────────────────────────────────

let started = false;
let lastStatusLogAt = 0;
/** One-time balance repairs at start; ticks wait for them (at most a minute). */
let startupRepairs: Promise<void> | null = null;

export function startAutotradeRunner(): void {
  // A capital reset that raced a tick could trip a fake daily-loss halt: clear those (once, at start).
  setTimeout(() => void clearResetHalts().then((names) => names.forEach((n) => logger.info(`[autotrade] ${n}: false halt from the capital reset cleared`))).catch(() => undefined), 5_000);
  // One-time balance repairs run before the first tick (the tick waits for them): a pass that read the
  // balance mid-repair would see the old cash and log the difference as a deposit or withdrawal.
  startupRepairs = import("./cashFlows.js")
    .then(async (m) => { await m.repairDec15Transfers(); await m.repairDec15TransfersV2(); await m.repairDec16Credit(); await m.repairDec16CreditSession(); })
    .catch((err) => logger.warn(`[autotrade] balance repairs: ${err instanceof Error ? err.message : String(err)}`));
  setTimeout(() => void clearCreditHalts().catch((err) => logger.warn(`[autotrade] credit halt check: ${err instanceof Error ? err.message : String(err)}`)), 8_000);
  if (started) return;
  started = true;
  startMemoryWatch();
  // Vision chart agent: reads daily + 4H charts after every 4H close (vision/visionAgent.ts).
  setTimeout(() => startVisionAgent(), 20_000);
  // Daily trading session review after the NY close (sessionReviewRunner.ts): journal + push/email.
  void import("../sessionReviewRunner.js").then((m) => m.startSessionReviews()).catch(() => undefined);
  // Daily study of the owner's hand trades (manualStudy.ts): setups ranked, lane evidence for training.
  void import("./manualStudy.js").then((m) => m.startManualStudy()).catch(() => undefined);
  logger.info(
    { intervalMs: TICK_MS, enabled: autotradeEnabled(), allowLive: liveTradingAllowed() },
    "[autotrade] runner started",
  );
  // Tick 2 seconds after each minute: candles close on the minute, so a
  // signal on a freshly closed 5m/15m/1H candle is acted on within seconds.
  setTimeout(() => {
    void runAutotradeTick().catch((err) => logger.error({ err }, "[autotrade] tick crashed"));
    setInterval(() => {
      void runAutotradeTick().catch((err) => logger.error({ err }, "[autotrade] tick crashed"));
    }, TICK_MS);
  }, TICK_MS - (Date.now() % TICK_MS) + 2_000);

  // Open positions: GenesisFX quotes every few seconds keep trailing stops
  // and exits at the broker's exact prices.
  setInterval(() => void fastPositionPass(), FAST_MS);

  // Live prices: OANDA stream (free) + breakout heads-ups.
  startOandaStream();
  // Alpaca real-time (owner's own bots only, opt-in with ALPACA_STREAM=true; never member-facing).
  startAlpacaStream();
  onBreakout((b) => {
    breakouts.unshift(b);
    breakouts.length = Math.min(breakouts.length, 30);
    notifyAdmins({
      level: "info",
      title: `${b.symbol} broke ${b.dir === "up" ? "above" : "below"} its 15m range`,
      body: `Live ${b.dir === "up" ? "↑" : "↓"} ${Number(b.price.toPrecision(6))} through ${Number(b.level.toPrecision(6))} (range ${Number(b.rangeLow.toPrecision(6))}–${Number(b.rangeHigh.toPrecision(6))}). The bot checks its setups on this market as the candle closes.`,
      dedupeKey: `breakout:${b.symbol}:${b.dir}`,
    });
  });

  // After a deploy or restart: resume right away (30s for migrations and the
  // DB pool to settle) instead of waiting a full interval, and tell the admins.
  {
    const boot = setTimeout(async () => {
      try {
        await ensureDemoStarters().catch((err) => logger.warn(`[autotrade] demo starter failed: ${err instanceof Error ? err.message : String(err)}`));
        const enabled = await db.select().from(autotradeAccountsTable).where(eq(autotradeAccountsTable.enabled, true));
        if (enabled.length) {
          notifyAdmins({
            level: "info",
            title: "Auto-trader restarted",
            body: `Server restarted and the bot resumed on ${enabled.map((a) => `${a.label}${a.environment === "live" ? " (LIVE)" : ""}${a.haltedReason ? " (halted)" : ""}`).join(", ")}.`,
            dedupeKey: "restart",
          });
        }
        await runAutotradeTick();
      } catch (err) {
        logger.error({ err }, "[autotrade] startup tick failed");
      }
    }, 30_000);
    boot.unref?.();
  }
}

startAutotradeRunner();

/**
 * Lifts daily-loss halts that trade credit caused (the "loss" equals the credit
 * that came out of equity) and starts the day at the cash equity. Runs at boot.
 */
export async function clearCreditHalts(): Promise<string[]> {
  const all = (await db.select().from(autotradeAccountsTable)) as AutotradeAccount[];
  const cleared: string[] = [];
  for (const a of all.filter((x) => isCreditHalt(x as any))) {
    await db
      .update(autotradeAccountsTable)
      .set({ haltedReason: null, haltedAt: null, dayStartEquity: a.lastEquity, dayStartDate: lossPeriodKey(new Date()), updatedAt: new Date() } as any)
      .where(eq(autotradeAccountsTable.id, a.id));
    await logEvent({ accountId: a.id, kind: "resume", message: `Halt lifted: the ${(a as { lastCredit?: number }).lastCredit?.toFixed(2)} "loss" was trade credit leaving the equity, not trading. Today starts at the cash equity.` });
    cleared.push(a.label);
  }
  if (cleared.length) logger.info(`[autotrade] false credit halts cleared on: ${cleared.join(", ")}`);
  return cleared;
}
