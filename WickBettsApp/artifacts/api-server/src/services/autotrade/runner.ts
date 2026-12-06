// Admin-only auto-trader runner (docs/adr/0012-admin-autotrade.md).
//
// Every TICK_MS it walks each enabled account:
//   1. reads equity and open positions from TradeLocker
//   2. rolls the day's starting equity at 00:00 UTC
//   3. if the daily loss limit is hit → halts the account and closes everything
//   4. otherwise, for each enabled strategy, checks the last CLOSED bar for a
//      signal, runs it through the risk manager, sizes it, and sends one
//      market order with an absolute stop loss and take profit attached
// Every decision is written to autotrade_events.
//
// Kill switches, checked on every tick:
//   AUTOTRADE_ENABLED=true      required for the runner to do anything
//   AUTOTRADE_ALLOW_LIVE=true   additionally required for live accounts
//   account.enabled             per-account toggle in the admin screen
//   account.haltedReason        set by the daily loss limit or "Stop & flatten"

import { randomUUID } from "node:crypto";
import { and, eq, gte, sql } from "drizzle-orm";
import {
  db,
  autotradeAccountsTable,
  autotradeStrategiesTable,
  autotradeEventsTable,
  type AutotradeAccount,
  type AutotradeStrategy,
} from "../../lib/db.js";
import { logger } from "../../lib/logger.js";
import { decryptSecret } from "../../lib/secretBox.js";
import { TradeLockerClient, type TlEnvironment, type TlPosition } from "./tradelocker.js";
import { closedBars, evaluateEmaCross, timeframeMs, type EmaCrossParams } from "./strategy.js";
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

export function autotradeEnabled(): boolean {
  return process.env.AUTOTRADE_ENABLED === "true";
}

export function liveTradingAllowed(): boolean {
  return process.env.AUTOTRADE_ALLOW_LIVE === "true";
}

// ── Clients ──────────────────────────────────────────────────────────────────

const clients = new Map<string, { key: string; client: TradeLockerClient }>();

/** Cached per account; rebuilt if the saved login changes. */
export function clientFor(acct: AutotradeAccount): TradeLockerClient {
  const key = `${acct.environment}|${acct.server}|${acct.email}|${acct.passwordCiphertext}`;
  const hit = clients.get(acct.id);
  if (hit && hit.key === key) return hit.client;
  const client = new TradeLockerClient({
    environment: acct.environment as TlEnvironment,
    server: acct.server,
    email: acct.email,
    password: decryptSecret(acct.passwordCiphertext),
  });
  clients.set(acct.id, { key, client });
  return client;
}

export function forgetClient(accountId: string): void {
  clients.delete(accountId);
}

// ── Events ───────────────────────────────────────────────────────────────────

type EventInput = Omit<typeof autotradeEventsTable.$inferInsert, "id" | "createdAt">;

export async function logEvent(e: EventInput): Promise<void> {
  try {
    await db.insert(autotradeEventsTable).values({ id: randomUUID(), ...e });
  } catch (err) {
    logger.error({ err, event: e }, "[autotrade] failed to write event");
  }
}

function rulesOf(a: AutotradeAccount): RiskRules {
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

function paramsOf(s: AutotradeStrategy): EmaCrossParams {
  return {
    fastPeriod: s.fastPeriod,
    slowPeriod: s.slowPeriod,
    trendPeriod: s.trendPeriod,
    atrPeriod: s.atrPeriod,
    stopAtrMultiple: s.stopAtrMultiple,
    rewardRiskRatio: s.rewardRiskRatio,
    direction: (s.direction as EmaCrossParams["direction"]) ?? "both",
  };
}

// ── Flatten / halt ───────────────────────────────────────────────────────────

/** Halts the account and closes every open position on it. */
export async function haltAndFlatten(acct: AutotradeAccount, reason: string): Promise<void> {
  await db
    .update(autotradeAccountsTable)
    .set({ haltedReason: reason, haltedAt: new Date(), updatedAt: new Date() })
    .where(eq(autotradeAccountsTable.id, acct.id));
  await logEvent({ accountId: acct.id, kind: "halt", message: reason });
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

// ── Tick ─────────────────────────────────────────────────────────────────────

let running = false;

export async function runAutotradeTick(now = new Date()): Promise<void> {
  if (!autotradeEnabled() || running) return;
  running = true;
  try {
    const accounts = await db
      .select()
      .from(autotradeAccountsTable)
      .where(eq(autotradeAccountsTable.enabled, true));
    for (const acct of accounts) {
      await tickAccount(acct, now).catch(async (err) => {
        const message = err instanceof Error ? err.message : String(err);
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

async function tickAccount(acct: AutotradeAccount, now: Date): Promise<void> {
  if (acct.environment === "live" && !liveTradingAllowed()) {
    throw new Error("Live account skipped: set AUTOTRADE_ALLOW_LIVE=true to trade live");
  }
  const client = clientFor(acct);
  const rules = rulesOf(acct);

  const state = await client.getAccountState(acct.brokerAccountId, acct.brokerAccNum);
  const equity = state.equity;
  if (equity === null) throw new Error("Could not read account equity from TradeLocker");

  // Roll the day at 00:00 UTC. A halt from the daily loss limit carries over
  // until you resume it by hand; the new day doesn't clear it.
  const today = utcDate(now);
  let dayStartEquity = acct.dayStartEquity ?? equity;
  if (acct.dayStartDate !== today) dayStartEquity = equity;
  await db
    .update(autotradeAccountsTable)
    .set({ dayStartDate: today, dayStartEquity, lastEquity: equity, lastTickAt: now, lastError: null })
    .where(eq(autotradeAccountsTable.id, acct.id));

  if (!acct.haltedReason && dailyLossBreached(rules, equity, dayStartEquity)) {
    const dd = dailyDrawdownPct(equity, dayStartEquity).toFixed(2);
    await haltAndFlatten(acct, `Daily loss limit hit: down ${dd}% (limit ${rules.maxDailyLossPct}%)`);
    return;
  }
  if (acct.haltedReason) return;

  const strategies = await db
    .select()
    .from(autotradeStrategiesTable)
    .where(and(eq(autotradeStrategiesTable.accountId, acct.id), eq(autotradeStrategiesTable.enabled, true)));
  if (strategies.length === 0) return;

  let positions: TlPosition[] = await client.getPositions(acct.brokerAccountId, acct.brokerAccNum);
  let tradesToday = await countTradesSince(acct.id, new Date(`${today}T00:00:00.000Z`));

  for (const strat of strategies) {
    const placed = await tickStrategy(acct, strat, rules, client, {
      now,
      equity,
      dayStartEquity,
      positions,
      tradesToday,
    });
    if (placed) {
      tradesToday++;
      positions = await client.getPositions(acct.brokerAccountId, acct.brokerAccNum);
    }
  }
}

async function countTradesSince(accountId: string, since: Date): Promise<number> {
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
async function tickStrategy(
  acct: AutotradeAccount,
  strat: AutotradeStrategy,
  rules: RiskRules,
  client: TradeLockerClient,
  ctx: { now: Date; equity: number; dayStartEquity: number; positions: TlPosition[]; tradesToday: number },
): Promise<boolean> {
  const tfMs = timeframeMs(strat.timeframe);
  if (!tfMs) throw new Error(`Unknown timeframe "${strat.timeframe}" on ${strat.symbol}`);

  const ins = await client.findInstrument(acct.brokerAccountId, acct.brokerAccNum, strat.symbol);
  if (!ins) throw new Error(`Symbol ${strat.symbol} not found on this TradeLocker account`);

  const lookback = Math.max(strat.slowPeriod, strat.trendPeriod, strat.atrPeriod) + 60;
  const nowMs = ctx.now.getTime();
  const bars = await client.getBars(acct.brokerAccNum, ins, strat.timeframe, nowMs - lookback * tfMs * 2, nowMs);
  const closed = closedBars(bars, tfMs, nowMs);
  const idea = evaluateEmaCross(closed, paramsOf(strat));
  if (!idea) return false;
  if (strat.lastSignalBarTime !== null && idea.barTime <= strat.lastSignalBarTime) return false;

  // Record the bar first so a failure below never re-fires the same signal.
  await db
    .update(autotradeStrategiesTable)
    .set({ lastSignalBarTime: idea.barTime, updatedAt: new Date() })
    .where(eq(autotradeStrategiesTable.id, strat.id));

  const base = { accountId: acct.id, strategyId: strat.id, symbol: strat.symbol, side: idea.side };
  await logEvent({ ...base, kind: "signal", message: idea.reason, entryPrice: idea.referencePrice });

  // Ignore signals from bars that closed more than one bar ago (e.g. right
  // after a restart or a broker outage). Chasing an old cross is how bots
  // buy tops.
  const barClose = idea.barTime + tfMs;
  if (nowMs - barClose > tfMs) {
    await logEvent({ ...base, kind: "risk_block", message: "Signal is stale (bar closed over one bar ago); skipped" });
    return false;
  }

  const mismatch = quoteCurrencyMismatch(strat.symbol, acct.currency);
  if (mismatch) {
    await logEvent({ ...base, kind: "risk_block", message: mismatch });
    return false;
  }

  const onSymbol = ctx.positions.filter((p) => p.tradableInstrumentId === ins.tradableInstrumentId).length;
  const verdict = checkEntry(
    rules,
    {
      equity: ctx.equity,
      dayStartEquity: ctx.dayStartEquity,
      openPositions: ctx.positions.length,
      openPositionsOnSymbol: onSymbol,
      tradesToday: ctx.tradesToday,
      halted: !!acct.haltedReason,
    },
    ctx.now,
  );
  if (!verdict.ok) {
    await logEvent({ ...base, kind: "risk_block", message: verdict.reason });
    return false;
  }

  const quote = await client.getQuote(acct.brokerAccNum, ins);
  const entry = idea.side === "buy" ? quote.ask : quote.bid;
  const { stopLoss, takeProfit } = bracketPrices(idea.side, entry, idea.stopDistance, strat.rewardRiskRatio);
  const sizing = sizePosition({
    equity: ctx.equity,
    riskPerTradePct: rules.riskPerTradePct,
    stopDistance: idea.stopDistance,
    contractSize: strat.contractSize,
    maxLotsPerOrder: rules.maxLotsPerOrder,
  });
  if (!sizing.ok) {
    await logEvent({ ...base, kind: "risk_block", message: sizing.reason, entryPrice: entry, stopLoss, takeProfit });
    return false;
  }

  const digits = priceDigits(entry);
  const sl = Number(stopLoss.toFixed(digits));
  const tp = Number(takeProfit.toFixed(digits));
  try {
    const { orderId, response } = await client.placeMarketBracket(
      acct.brokerAccountId,
      acct.brokerAccNum,
      ins,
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
      message: `${idea.side.toUpperCase()} ${sizing.lots} ${strat.symbol} @ ~${entry}, risking ~${sizing.riskAmount.toFixed(2)}`,
      payload: response as any,
    });
    return true;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    await logEvent({ ...base, kind: "order_failed", lots: sizing.lots, entryPrice: entry, stopLoss: sl, takeProfit: tp, message });
    return false;
  }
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

/**
 * Sizing assumes P&L is in the account currency. For a 6-letter FX pair
 * (EURGBP, USDJPY…) that's only true when the quote currency matches.
 */
export function quoteCurrencyMismatch(symbol: string, accountCurrency: string | null): string | null {
  const sym = symbol.toUpperCase().replace(/[^A-Z]/g, "");
  if (!accountCurrency || sym.length !== 6) return null;
  const quote = sym.slice(3);
  const ccy = accountCurrency.toUpperCase();
  return quote === ccy
    ? null
    : `${symbol} is quoted in ${quote} but the account is in ${ccy}; position sizing would be wrong, so it's blocked`;
}

// ── Scheduler ────────────────────────────────────────────────────────────────

let started = false;

export function startAutotradeRunner(): void {
  if (started) return;
  started = true;
  logger.info(
    { intervalMs: TICK_MS, enabled: autotradeEnabled(), allowLive: liveTradingAllowed() },
    "[autotrade] runner started",
  );
  setInterval(() => {
    void runAutotradeTick().catch((err) => logger.error({ err }, "[autotrade] tick crashed"));
  }, TICK_MS);
}

startAutotradeRunner();
