// Copy trading for GenesisFX (TradeLocker). Called the moment the leader's
// order is accepted; every follower is copied in parallel. A copy is a normal
// bot order on the follower: logged as order_placed with its stop and target,
// so the follower's own protection (broker stop check, enforced stop,
// break-even at 20%, trailing) looks after it like any other trade.

import { knownOwner } from "../ownership.js";
import { eq } from "drizzle-orm";
import { db, autotradeAccountsTable, autotradeCopyLinksTable, type AutotradeAccount } from "../../../lib/db.js";
import { logger } from "../../../lib/logger.js";
import { notifyAdmins } from "../../../utils/adminAlerts.js";
import { accountTradesIn, getBotMode } from "../../botMode.js";
import { accountTradingEquity } from "../../capital.js";
import { accountFunds, applyMarginCap, blownReason, marginCapLots, openPnlOf } from "../accountFunds.js";
import { effectiveRiskPct, resolveInstrument } from "../execution.js";
import { RISK_LIMITS, checkEntry, sizePosition } from "../risk.js";
import { clientFor, countTradesSince, liveTradingAllowed, logEvent, priceDigits, rulesOf } from "../runner.js";
import { trades247, type CanonSymbol } from "../symbols.js";
import { termsAcceptedByOwner } from "../terms.js";
import { closeLink, copyIndex, openLinks, recordLink } from "./groups.js";
import { COPY_LIMITS, copyCheck, near, withTimeout, type LeaderTrade } from "./plan.js";
import { lossPeriodKey } from "../sessions.js";
import type { TradeBasis } from "../../tradeBasis.js";

const sideOf = (s: string) => (/sell|short/i.test(s) ? "sell" : "buy") as "buy" | "sell";
/** Leader order ids already copied in this process (a second call never double-places). */
const copied = new Set<string>();

/** t.basis: the leader lane's stat card, so each copy shows why it was taken. */
export async function copyTradeLockerEntry(leader: AutotradeAccount, t: LeaderTrade & { symbol: CanonSymbol; orderId: string | null; basis?: TradeBasis | null }): Promise<void> {
  const g = (await copyIndex()).byLeader.get(leader.id);
  if (!g || g.group.kind !== "tradelocker" || !g.followers.length) return;
  const onceKey = `${leader.id}|${t.orderId ?? `${t.symbol}|${t.side}|${t.entry}|${t.at}`}`;
  if (copied.has(onceKey)) return;
  copied.add(onceKey);
  if (copied.size > 5_000) copied.clear();
  if (!(await termsAcceptedByOwner())) {
    await logEvent({ accountId: leader.id, kind: "copy_skipped", symbol: t.symbol, side: t.side, message: "Copy trading paused: accept the automated trading terms in the Setup guide" });
    return;
  }
  const mode = await getBotMode("futures").catch(() => "demo" as const);
  const rows = (await db.select().from(autotradeAccountsTable)) as AutotradeAccount[];
  const results = await Promise.allSettled(
    g.followers.map(async (f) => {
      const acct = rows.find((r) => r.id === f.accountId);
      if (!acct) return;
      await copyOne(leader, acct, f.multiplier, g.group.id, t, mode);
    }),
  );
  for (const r of results) if (r.status === "rejected") logger.warn(`[copy] ${leader.label}: ${r.reason instanceof Error ? r.reason.message : String(r.reason)}`);
}

async function copyOne(leader: AutotradeAccount, acct: AutotradeAccount, multiplier: number, groupId: string, t: LeaderTrade & { symbol: CanonSymbol; basis?: TradeBasis | null }, mode: "demo" | "live") {
  const base = { groupId, leaderAccountId: leader.id, followerAccountId: acct.id, symbol: t.symbol, side: t.side, leaderEntry: t.entry, leaderKey: null };
  const skip = async (reason: string) => {
    await recordLink({ ...base, followerEntry: null, stopLoss: t.stop, takeProfit: t.target, qty: null, status: "skipped", reason });
    await logEvent({ accountId: acct.id, kind: "copy_skipped", symbol: t.symbol, side: t.side, message: `Copy of ${leader.label}'s ${t.side} ${t.symbol} skipped: ${reason}` });
  };
  if (!acct.enabled) return skip("the bot can't trade this account (turn it on to receive copies)");
  if (acct.provider !== "tradelocker") return skip("not a GenesisFX account");
  if (!accountTradesIn(acct.environment, mode)) return skip(`Futures is in ${mode.toUpperCase()} mode`);
  if (acct.environment === "live" && !liveTradingAllowed()) return skip("live trading is off on the server");
  if (acct.haltedReason) return skip(`halted: ${acct.haltedReason}`);

  const client = clientFor(acct);
  const inst = await resolveInstrument(client, acct, t.symbol);
  const [quote, state, positions] = await Promise.all([
    client.getQuote(acct.brokerAccNum, inst.ins),
    client.getAccountState(acct.brokerAccountId, acct.brokerAccNum),
    client.getPositions(acct.brokerAccountId, acct.brokerAccNum, { fresh: true }),
  ]);
  const price = t.side === "buy" ? quote.ask : quote.bid;
  const onSymbol = positions.filter((p) => p.tradableInstrumentId === inst.ins.tradableInstrumentId);
  const chk = copyCheck({ trade: t, followerPrice: price, nowMs: Date.now(), followerSides: onSymbol.map((p) => sideOf(p.side)), alreadyCopied: false });
  if (!chk.ok) return skip(chk.reason);

  if (state.equity === null) return skip("couldn't read the account's equity");
  const funds = accountFunds({ balance: state.balance, equity: state.equity, raw: state.raw, leverage: acct.leverage });
  // Real cash only: trade credit adds buying power, never risk. Cash gone = blown: no copies.
  const blown = blownReason(funds);
  if (blown) return skip(blown);
  const equity = await accountTradingEquity(acct, funds.cashEquity, openPnlOf(funds, state));
  const rules = rulesOf(acct);
  const today = new Date().toISOString().slice(0, 10);
  const gate = checkEntry(
    rules,
    {
      equity,
      dayStartEquity: acct.dayStartDate === lossPeriodKey(new Date()) && acct.dayStartEquity ? acct.dayStartEquity : equity,
      openPositions: positions.length,
      openPositionsOnSymbol: onSymbol.length,
      tradesToday: await countTradesSince(acct.id, new Date(`${today}T00:00:00.000Z`)),
      halted: Boolean(acct.haltedReason),
    },
    new Date(),
    { trades247: trades247(t.symbol), ignoreHours: true },
  );
  if (!gate.ok) return skip(gate.reason);

  const riskPct = Math.min(RISK_LIMITS.maxRiskPerTradePct, effectiveRiskPct(acct, null, equity) * multiplier);
  const riskSized = sizePosition({
    equity,
    riskPerTradePct: riskPct,
    stopDistance: chk.stopDistance,
    contractSize: inst.contractSize,
    quoteToAccount: inst.quoteToAccount,
    maxLotsPerOrder: rules.maxLotsPerOrder,
    minLot: inst.minLot,
    lotStep: inst.lotStep,
  });
  if (!riskSized.ok) return skip(riskSized.reason);
  const sizing = applyMarginCap(riskSized, marginCapLots({ freeMargin: funds.freeMargin, price, contractSize: inst.contractSize, quoteToAccount: inst.quoteToAccount, leverage: funds.leverage, lotStep: inst.lotStep }), inst.minLot);
  if (!sizing.ok) return skip(sizing.reason);

  const digits = priceDigits(price);
  const sl = Number(t.stop.toFixed(digits));
  // GenesisFX orders always carry a target; with none on the leader, park it far (4R) and let the trail work.
  const tp = Number((t.target ?? price + (t.side === "buy" ? 4 : -4) * chk.stopDistance).toFixed(digits));
  try {
    const { orderId } = await withTimeout(client.placeMarketBracket(acct.brokerAccountId, acct.brokerAccNum, inst.ins, t.side, sizing.lots, sl, tp, `wick-copy-${leader.id.slice(0, 6)}`));
    await logEvent({
      accountId: acct.id,
      kind: "order_placed",
      symbol: t.symbol,
      side: t.side,
      lots: sizing.lots,
      entryPrice: price,
      stopLoss: sl,
      takeProfit: tp,
      brokerOrderId: orderId,
      message: `[copy of ${leader.label}] ${t.side.toUpperCase()} ${sizing.lots} ${t.symbol} @ ~${price} (leader ${t.entry}), stop ${sl}, target ${tp}, risking ~${sizing.riskAmount.toFixed(2)} ${inst.accountCurrency} (${riskPct.toFixed(2)}%)`,
      ...(t.basis ? { payload: { basis: { ...t.basis, why: `copy of ${leader.label}: ${t.basis.why ?? ""}` } } as any } : {}),
    });
    await recordLink({ ...base, followerEntry: price, stopLoss: sl, takeProfit: tp, qty: sizing.lots, status: "open", reason: null });
  } catch (err) {
    const timeout = Boolean((err as { timeout?: boolean })?.timeout);
    // No answer: look before deciding. Never send it again blind (that's how duplicates happen).
    if (timeout) {
      const after = await client.getPositions(acct.brokerAccountId, acct.brokerAccNum, { fresh: true }).catch(() => null);
      const landed = after?.find((p) => knownOwner(acct.id, p.id) !== "hand" && p.tradableInstrumentId === inst.ins.tradableInstrumentId && sideOf(p.side) === t.side && near(p.avgPrice, price, 0.01));
      if (landed) {
        await logEvent({ accountId: acct.id, kind: "order_placed", symbol: t.symbol, side: t.side, lots: landed.qty, entryPrice: landed.avgPrice, stopLoss: sl, takeProfit: tp, message: `[copy of ${leader.label}] broker was slow but the order filled: ${t.side.toUpperCase()} ${landed.qty} ${t.symbol} @ ${landed.avgPrice}, stop ${sl}`, ...(t.basis ? { payload: { basis: { ...t.basis, why: `copy of ${leader.label}: ${t.basis.why ?? ""}` } } as any } : {}) });
        await recordLink({ ...base, followerEntry: landed.avgPrice, stopLoss: sl, takeProfit: tp, qty: landed.qty, status: "open", reason: "confirmed after a slow broker answer" });
        return;
      }
    }
    const message = err instanceof Error ? err.message : String(err);
    await recordLink({ ...base, followerEntry: null, stopLoss: sl, takeProfit: tp, qty: sizing.lots, status: "failed", reason: message });
    await logEvent({ accountId: acct.id, kind: "order_failed", symbol: t.symbol, side: t.side, message: `[copy of ${leader.label}] ${message}${timeout ? " (not retried; no matching position found)" : ""}` });
    notifyAdmins({ accountId: acct.id, level: "warning", title: `Copy failed: ${acct.label}`, body: `${t.side} ${t.symbol} from ${leader.label}: ${message}. Nothing was retried; check the account at the broker.`, dedupeKey: `copyfail:${acct.id}:${t.symbol}:${Math.floor(Date.now() / 60_000)}` });
  }
}

/**
 * The leader's position is gone: close the followers' copies of it (when the
 * group mirrors exits), so a manual close, halt or flat-by on the leader
 * reaches every follower. A copy already closed at its own stop is just marked done.
 */
export async function mirrorTradeLockerClose(leader: AutotradeAccount, closed: { symbol: string | null; side: "buy" | "sell"; entry: number }): Promise<void> {
  if (!closed.symbol) return;
  const links = (await openLinks(leader.id)).filter((l) => l.symbol === closed.symbol && l.side === closed.side && near(l.leaderEntry, closed.entry, 0.005));
  if (!links.length) return;
  const idx = await copyIndex();
  const mirror = idx.byLeader.get(leader.id)?.group.mirrorExits ?? true;
  const rows = (await db.select().from(autotradeAccountsTable)) as AutotradeAccount[];
  await Promise.allSettled(
    links.map(async (l) => {
      const acct = rows.find((r) => r.id === l.followerAccountId);
      if (!acct || acct.provider !== "tradelocker") return closeLink(l.id);
      const client = clientFor(acct);
      const inst = await resolveInstrument(client, acct, l.symbol).catch(() => null);
      const positions = await client.getPositions(acct.brokerAccountId, acct.brokerAccNum, { fresh: true });
      // Never a position the owner opened by hand on the follower account.
      const pos = positions.find((p) => knownOwner(acct.id, p.id) !== "hand" && (!inst || p.tradableInstrumentId === inst.ins.tradableInstrumentId) && sideOf(p.side) === l.side && l.followerEntry !== null && near(p.avgPrice, l.followerEntry, 0.01));
      if (!pos) return closeLink(l.id);
      if (!mirror) return; // the copy runs on its own stop and target
      try {
        await withTimeout(client.closePosition(acct.brokerAccNum, pos.id));
        await closeLink(l.id);
        await logEvent({ accountId: acct.id, kind: "copy_closed", symbol: l.symbol, side: l.side, message: `${leader.label}'s ${l.side} ${l.symbol} closed: this copy closed at market too` });
      } catch (err) {
        await logEvent({ accountId: acct.id, kind: "protect_failed", symbol: l.symbol, side: l.side, message: `${leader.label}'s trade closed but closing this copy FAILED (${err instanceof Error ? err.message : String(err)}); its own stop still protects it. Check it at the broker.` });
      }
    }),
  );
}

/** Copy records stuck open for a follower with no matching position (closed at its own stop/target): tidy up. */
export async function settleFollowerLinks(acct: AutotradeAccount, positions: Array<{ tradableInstrumentId: number; side: string; avgPrice: number }>): Promise<void> {
  const links = (await db.select().from(autotradeCopyLinksTable).where(eq(autotradeCopyLinksTable.followerAccountId, acct.id))).filter(
    (l: any) => l.status === "open" && Date.now() - new Date(l.openedAt).getTime() > 60_000,
  );
  for (const l of links as any[]) {
    const still = positions.some((p) => sideOf(p.side) === l.side && l.followerEntry !== null && near(p.avgPrice, l.followerEntry, 0.01));
    if (!still) await closeLink(l.id);
  }
}

export { COPY_LIMITS };
