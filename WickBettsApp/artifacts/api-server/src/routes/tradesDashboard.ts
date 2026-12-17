// Active trades and P&L across everything the admin bots run, with a
// Futures / Crypto split (docs/adr/0013-crypto-bot.md).
//   Futures = GenesisFX index, metal and FX CFDs
//   Crypto  = GenesisFX BTC/ETH/SOL CFDs + pump.fun positions
// Mounted at /api/admin/trades behind requireAuth + requireAdmin.

import { livePrice } from "../services/autotrade/livePrices.js";
import { Router, type Request, type Response } from "express";
import { and, desc, eq, gte, inArray } from "drizzle-orm";
import {
  db,
  autotradeAccountsTable,
  autotradeEventsTable,
  autotradeStrategiesTable,
  autotradeTradesTable,
  cryptoPlaybooksTable,
  cryptoPositionsTable,
  optionLanesTable,
  propLanesTable,
  type AutotradeAccount,
  type AutotradeStrategy,
  type CryptoPlaybook,
  type CryptoPosition,
  type OptionLane,
  type PropLane,
} from "../lib/db.js";
import { requireAuth, requireAdmin } from "../middlewares/requireAuth.js";
import { clientFor, logEvent, trackedTradeInfo } from "../services/autotrade/runner.js";
import { SYMBOL_SPECS, canonicalSymbol } from "../services/autotrade/symbols.js";
import { currentCryptoContext, loadCryptoSettings } from "../services/crypto/cryptoRunner.js";
import { closeOne, positionView } from "./cryptobot.js";
import { getBotMode } from "../services/botMode.js";
import { streamsHub } from "../services/autotrade/streams.js";
import { tradovateClientFor, trackedTradovateInfo } from "../services/autotrade/tradovateRunner.js";
import { trackedPropInfo } from "../services/autotrade/propfirm/runner.js";
import { asBasis, cryptoPlaybookBasis, handBasis, optionLaneBasis, propLaneBasis, strategyBasis, unmatchedBasis, type TradeBasis } from "../services/tradeBasis.js";
import { FUTURES_ROOT, lastFuturesPrice } from "../services/autotrade/databento.js";
import { moneyAt, moneyPerPoint, summarize, type DashboardTrade } from "../services/tradesSummary.js";
import { forceCloseLabTrade, openLabTrades } from "../services/alpaca/lab.js";
import { accountKey, capitalRow, optionsCapital } from "../services/capital.js";
import * as alpaca from "../services/alpaca/client.js";
import { optionPaperTradesTable, type OptionPaperTrade } from "../lib/db.js";
import { responseCache } from "../middlewares/responseCache.js";

const router = Router();
router.use(requireAuth, requireAdmin, responseCache());

const sameDir = (a: string | null | undefined, b: string) => (/buy|long/i.test(String(a)) ? "long" : "short") === b;

/**
 * Finds the lane and stat card behind each open trade (services/tradeBasis.ts):
 * the snapshot the bot stamped when it entered, else the lane's current grading.
 * Rows are loaded once per request and only when a trade needs them.
 */
function basisResolver() {
  let strategies: Promise<Map<string, AutotradeStrategy>> | null = null;
  let propLanes: Promise<Map<string, PropLane>> | null = null;
  const orders = new Map<string, Promise<any[]>>();
  const strategy = async (id: string) => {
    strategies ??= db.select().from(autotradeStrategiesTable).then((rows: AutotradeStrategy[]) => new Map(rows.map((s) => [s.id, s])));
    return (await strategies).get(id) ?? null;
  };
  const propLane = async (id: string) => {
    propLanes ??= db.select().from(propLanesTable).then((rows: PropLane[]) => new Map(rows.map((l) => [l.id, l])));
    return (await propLanes).get(id) ?? null;
  };
  /** The bot's orders on this account over the last 3 days, newest first: used when the runner's in-memory record is gone (a restart). */
  const recentOrders = (accountId: string) => {
    let p = orders.get(accountId);
    if (!p) {
      p = db
        .select()
        .from(autotradeEventsTable)
        .where(and(eq(autotradeEventsTable.accountId, accountId), eq(autotradeEventsTable.kind, "order_placed"), gte(autotradeEventsTable.createdAt, new Date(Date.now() - 3 * 86_400_000))))
        .orderBy(desc(autotradeEventsTable.createdAt))
        .limit(80)
        .catch(() => []) as Promise<any[]>;
      orders.set(accountId, p);
    }
    return p;
  };
  const fromOrder = async (accountId: string, sym: string | null, side: "long" | "short"): Promise<TradeBasis | null> => {
    if (!sym) return null;
    const ev = (await recentOrders(accountId)).find((e) => (canonicalSymbol(String(e.symbol)) ?? e.symbol) === sym && sameDir(e.side, side));
    if (!ev) return null;
    const snap = asBasis((ev.payload as { basis?: unknown } | null)?.basis);
    if (snap) return snap;
    const s = ev.strategyId ? await strategy(ev.strategyId) : null;
    return s ? strategyBasis(s, null, "current") : null;
  };
  return {
    /** GenesisFX (TradeLocker) position. */
    async tradelocker(acctId: string, positionId: string, sym: string | null, side: "long" | "short"): Promise<TradeBasis> {
      const info = trackedTradeInfo(`${acctId}:${positionId}`);
      if (info?.basis) return info.basis;
      if (info?.hand) return handBasis();
      const s = info?.strategyId ? await strategy(info.strategyId) : null;
      if (s) return strategyBasis(s, info!.why, "current");
      return (await fromOrder(acctId, sym, side)) ?? unmatchedBasis(info?.why);
    },
    /** Tradovate contract: a prop lane on Lucid accounts, a GenesisFX lane on the micro otherwise. */
    async tradovate(acctId: string, contractId: number, sym: string | null, side: "long" | "short"): Promise<TradeBasis> {
      const key = `${acctId}:${contractId}`;
      const prop = trackedPropInfo(key);
      if (prop?.basis) return prop.basis;
      const pl = prop ? await propLane(prop.laneId) : null;
      if (pl) return propLaneBasis(pl, prop!.why, "current");
      const tv = trackedTradovateInfo(key);
      if (tv?.basis) return tv.basis;
      const s = tv?.laneId ? await strategy(tv.laneId) : null;
      if (s) return strategyBasis(s, tv!.why, "current");
      return (await fromOrder(acctId, sym, side)) ?? unmatchedBasis(prop?.why ?? tv?.why);
    },
  };
}

// GET /api/admin/trades?filter=all|futures|crypto&view=live|demo
// view: LIVE = live accounts and the live crypto wallet (real money); DEMO =
// demo accounts, the crypto paper wallet and the options lab. Default: the
// Futures switch's current mode.
router.get("/", async (req: Request, res: Response) => {
  const filter = req.query.filter === "futures" || req.query.filter === "crypto" || req.query.filter === "options" ? req.query.filter : "all";
  const view: "live" | "demo" = req.query.view === "live" || req.query.view === "demo" ? req.query.view : await getBotMode("futures");
  const trades: DashboardTrade[] = [];
  const errors: string[] = [];
  const lanes = basisResolver();
  const accountsToday: Array<{ account: string; live: boolean; equity: number | null; todayPnl: number | null; currency: string | null; cashBalance?: number | null; credit?: number | null; freeMargin?: number | null }> = [];

  // GenesisFX accounts: live positions from TradeLocker.
  const accounts = ((await db.select().from(autotradeAccountsTable)) as AutotradeAccount[]).filter((a) => (a.environment === "live") === (view === "live"));
  await Promise.all(
    (accounts as AutotradeAccount[]).map(async (a) => {
      // Equity straight from the stream when it's on (real time), else the last runner tick.
      // Demo accounts with starting capital show their own account, not the broker's demo balance.
      const capped = a.environment !== "live" && (await capitalRow(accountKey(a.id)).catch(() => null)) !== null;
      // Live: the bot's cash-based equity (trade credit out), not the broker's credit-inflated figure.
      const eq = capped || a.environment === "live" ? a.lastEquity : streamsHub.account(a.brokerAccountId)?.status?.equity ?? a.lastEquity;
      accountsToday.push({
        account: a.label,
        live: a.environment === "live",
        equity: eq,
        todayPnl: eq !== null && a.dayStartEquity !== null ? eq - a.dayStartEquity : null,
        currency: a.currency,
        cashBalance: a.lastCashBalance ?? null,
        credit: a.lastCredit ?? null,
        freeMargin: a.lastMarginAvailable ?? null,
      } as (typeof accountsToday)[number]);
      if (a.provider === "tradovate") {
        // Tradovate micro futures: P&L from the last Databento price × $/point.
        try {
          const tv = tradovateClientFor(a);
          for (const p of await tv.getPositions(Number(a.brokerAccountId))) {
            const name = await tv.contractName(p.contractId);
            const sym = (Object.entries(FUTURES_ROOT).find(([, f]) => name.startsWith(f!.root))?.[0] ?? null) as keyof typeof FUTURES_ROOT | null;
            const f = sym ? FUTURES_ROOT[sym]! : null;
            const last = sym ? lastFuturesPrice(sym)?.price ?? null : null;
            const pnl = f && last !== null && p.netPrice !== null ? (last - p.netPrice) * p.netPos * f.pointValue : null;
            const side = p.netPos > 0 ? ("long" as const) : ("short" as const);
            const basis = await lanes.tradovate(a.id, p.contractId, sym, side).catch(() => null);
            trades.push({
              id: `${a.id}:tv${p.contractId}`,
              category: "futures",
              source: "genesisfx",
              account: `${a.label} · Tradovate`,
              live: a.environment === "live",
              symbol: name,
              name: f?.label ?? name,
              side,
              size: `${Math.abs(p.netPos)} contract${Math.abs(p.netPos) === 1 ? "" : "s"}`,
              entry: p.netPrice ?? 0,
              current: last,
              pnlUsd: pnl,
              pnlPct: pnl !== null && f && p.netPrice ? (pnl / (Math.abs(p.netPos) * p.netPrice * f.pointValue)) * 100 : null,
              openedAt: null,
              basis,
            });
          }
        } catch (err) {
          errors.push(`${a.label}: ${err instanceof Error ? err.message : String(err)}`);
        }
        return;
      }
      try {
        const client = clientFor(a);
        const [positions, instruments] = await Promise.all([
          client.getPositions(a.brokerAccountId, a.brokerAccNum),
          client.getInstruments(a.brokerAccountId, a.brokerAccNum),
        ]);
        for (const p of positions) {
          const ins = instruments.find((i) => i.tradableInstrumentId === p.tradableInstrumentId);
          const name = ins?.name ?? String(p.tradableInstrumentId);
          const sym = canonicalSymbol(name.replace(/[._-].*$/, "")) ?? canonicalSymbol(name);
          const notional = p.avgPrice * p.qty * (sym ? SYMBOL_SPECS[sym].defaultContractSize : 1);
          const side = /sell|short/i.test(p.side) ? ("short" as const) : ("long" as const);
          const basis = await lanes.tradelocker(a.id, p.id, sym, side).catch(() => null);
          const current = sym ? livePrice(sym)?.price ?? null : null;
          const info = trackedTradeInfo(`${a.id}:${p.id}`);
          const perPoint = moneyPerPoint({ side, entry: p.avgPrice, current, pnl: p.unrealizedPl, lots: p.qty, contractSize: sym ? SYMBOL_SPECS[sym].defaultContractSize : 1 });
          const at = (lv: number | null | undefined) => moneyAt(lv, { side, entry: p.avgPrice }, perPoint);
          trades.push({
            id: `${a.id}:${p.id}`,
            // Everything a GenesisFX account trades is the Futures bot's, BTCUSD / ETHUSD / SOLUSD included
            // ("crypto" is the pump.fun bot). Labelled by symbol, they vanished from the Futures panel.
            category: "futures",
            source: "genesisfx",
            account: a.label,
            live: a.environment === "live",
            symbol: sym ?? name,
            name: sym ? SYMBOL_SPECS[sym].label : name,
            side,
            size: `${p.qty} lots`,
            entry: p.avgPrice,
            // Live price: GenesisFX's quote, or the stream adjusted to it.
            current,
            stop: info?.stop ?? null,
            target: info?.target ?? null,
            initialStop: info?.initialStop ?? null,
            stopUsd: at(info?.stop),
            targetUsd: at(info?.target),
            riskUsd: info?.initialStop ? at(info.initialStop) : null,
            trailed: info?.trailed ?? false,
            // Fresh from GenesisFX on each request (positions are re-quoted every few seconds).
            pnlUsd: p.unrealizedPl,
            pnlPct: p.unrealizedPl !== null && notional > 0 ? (p.unrealizedPl / notional) * 100 : null,
            openedAt: null,
            basis,
          });
        }
      } catch (err) {
        errors.push(`${a.label}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }),
  );

  // pump.fun positions: the live wallet in LIVE view, the paper wallet in DEMO view.
  const settings = { ...(await loadCryptoSettings()), mode: view === "live" ? ("live" as const) : ("paper" as const) };
  const { solUsd } = await currentCryptoContext().catch(() => ({ solUsd: null as number | null }));
  const open = await db
    .select()
    .from(cryptoPositionsTable)
    .where(and(eq(cryptoPositionsTable.status, "open"), eq(cryptoPositionsTable.mode, settings.mode)));
  // Crypto playbooks' current records, for positions opened before entries carried their stat card.
  const playbooks = open.length ? new Map(((await db.select().from(cryptoPlaybooksTable).catch(() => [])) as CryptoPlaybook[]).map((r) => [r.id, r])) : new Map<string, CryptoPlaybook>();
  for (const p of open as CryptoPosition[]) {
    const v = positionView(p, solUsd);
    const snap = asBasis((p.meta as { basis?: unknown } | null)?.basis);
    trades.push({
      id: p.id,
      category: "crypto",
      source: "pumpfun",
      account: settings.mode === "live" ? "Crypto bot" : "Crypto bot (paper)",
      live: settings.mode === "live",
      symbol: p.symbol,
      name: p.name,
      side: "long",
      size: `${p.entrySol.toFixed(3)} SOL`,
      entry: p.entryPriceSol,
      current: p.lastPriceSol,
      pnlUsd: v.pnlUsd,
      pnlPct: v.pnlPct,
      pnlSol: v.pnlSol,
      openedAt: p.openedAt.toISOString(),
      link: v.links.dexscreener,
      basis: snap ?? cryptoPlaybookBasis(p.strategy, playbooks.get(p.strategy) ?? null, null, "current"),
    });
  }

  // Options bot: open lab paper trades (Alpaca), valued at the bid (what a sale would get).
  // Paper only: shown in the DEMO view.
  const labOpen = view === "demo" ? await openLabTrades().catch(() => []) : [];
  const labLaneIds = [...new Set(labOpen.map((x) => x.t.laneId))];
  const labLanes = labLaneIds.length ? new Map(((await db.select().from(optionLanesTable).where(inArray(optionLanesTable.id, labLaneIds)).catch(() => [])) as OptionLane[]).map((l) => [l.id, l])) : new Map<string, OptionLane>();
  for (const { t, bid, mid } of labOpen) {
    const snap = asBasis((t.features as { basis?: unknown } | null)?.basis);
    const lane = labLanes.get(t.laneId);
    const entry = t.entryPrice ?? 0;
    const pnl = bid !== null ? (bid - entry) * 100 * t.qty : null;
    trades.push({
      id: `opt:${t.id}`,
      category: "options",
      source: "optionslab",
      account: "Options (paper)",
      live: false,
      symbol: t.contract,
      name: `${t.underlying} ${t.side}`,
      side: "long",
      optionType: t.side === "put" ? "put" : "call",
      size: `${t.qty} contract${t.qty === 1 ? "" : "s"}`,
      entry,
      current: mid ?? bid,
      pnlUsd: pnl,
      pnlPct: pnl !== null && entry > 0 ? (pnl / (entry * 100 * t.qty)) * 100 : null,
      openedAt: t.openedAt.toISOString(),
      basis: snap ?? (lane ? optionLaneBasis(lane, null, "current") : unmatchedBasis("This trade's options lane is no longer in the lab.")),
    });
  }

  // pump.fun realized today.
  const d = new Date();
  const since = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const closedToday = await db
    .select()
    .from(cryptoPositionsTable)
    .where(and(eq(cryptoPositionsTable.mode, settings.mode), gte(cryptoPositionsTable.closedAt, since)));
  const pumpRealizedSol = closedToday.reduce((s: number, p: CryptoPosition) => s + p.solOut - p.entrySol, 0);

  // Today's closed trades, so Bot World shows settled bubbles (not only open ones).
  const modeAccounts = accounts;
  const fxClosed = modeAccounts.length
    ? await db
        .select()
        .from(autotradeTradesTable)
        .where(and(inArray(autotradeTradesTable.accountId, modeAccounts.map((a) => a.id)), gte(autotradeTradesTable.closedAt, since)))
        .orderBy(desc(autotradeTradesTable.closedAt))
        .limit(24)
    : [];
  const labelOf = new Map(modeAccounts.map((a) => [a.id, a.label]));
  const recent = [
    ...(fxClosed as any[]).map((t) => {
      const sym = canonicalSymbol(String(t.symbol));
      if (t.side === "adjust") {
        // A cash change no recorded trade explains (cashFlows.insertUnmatched).
        return {
          id: `closed:${t.id}`,
          closed: true,
          category: "futures" as const,
          source: "genesisfx" as const,
          account: labelOf.get(t.accountId) ?? "GenesisFX",
          symbol: "Unmatched",
          name: "Unmatched balance change",
          side: "adjust" as const,
          size: "fees, swaps or unrecorded trades",
          pnlUsd: t.pnl,
          pnlPct: null,
          closedAt: t.closedAt,
          exitReason: null,
        };
      }
      const manual = (t.meta as { manual?: boolean } | null)?.manual === true;
      const reason = [t.exitReason, manual ? "opened by hand" : null, t.estimated ? "est." : null].filter(Boolean).join(" · ") || null;
      return {
        id: `closed:${t.id}`,
        closed: true,
        category: "futures" as const, // GenesisFX closes belong to the Futures bot, crypto CFDs included
        source: "genesisfx" as const,
        account: labelOf.get(t.accountId) ?? "GenesisFX",
        symbol: sym ?? t.symbol,
        name: sym ? SYMBOL_SPECS[sym].label : t.symbol,
        side: /sell|short/i.test(String(t.side)) ? "short" : "long",
        size: `${t.lots} lots`,
        pnlUsd: t.pnl,
        pnlPct: t.risk && t.pnl !== null ? (t.pnl / t.risk) * 100 : null,
        closedAt: t.closedAt,
        exitReason: reason,
        lane: asBasis((t.meta as { basis?: unknown } | null)?.basis)?.title ?? null,
      };
    }),
    ...(closedToday as CryptoPosition[])
      .filter((p) => p.status === "closed")
      .sort((a, b) => (b.closedAt?.getTime() ?? 0) - (a.closedAt?.getTime() ?? 0))
      .slice(0, 24)
      .map((p) => {
        const pnlSol = p.solOut - p.entrySol;
        return {
          id: `closed:${p.id}`,
          closed: true,
          category: "crypto" as const,
          source: "pumpfun" as const,
          account: settings.mode === "live" ? "Crypto bot" : "Crypto bot (paper)",
          symbol: p.symbol,
          name: p.name,
          side: "long" as const,
          size: `${p.entrySol.toFixed(3)} SOL`,
          pnlUsd: solUsd !== null ? pnlSol * solUsd : null,
          pnlPct: p.entrySol > 0 ? (pnlSol / p.entrySol) * 100 : null,
          pnlSol,
          closedAt: p.closedAt,
          exitReason: p.exitReason,
        };
      }),
  ];

  // Options bot today (paper) and its balance: its own capital account and Alpaca's paper equity.
  const labClosed = view === "demo" ? ((await db.select().from(optionPaperTradesTable).where(and(eq(optionPaperTradesTable.status, "closed"), gte(optionPaperTradesTable.closedAt, since)))) as OptionPaperTrade[]) : [];
  const optRealized = labClosed.reduce((a, t) => a + (t.pnlUsd ?? 0), 0);
  const cap = await optionsCapital().catch(() => null);
  const alpacaEquity = alpaca.alpacaConfigured() ? await alpaca.account().then((a) => a.equity).catch(() => null) : null;
  const optOpenPnl = trades.filter((t) => t.category === "options").reduce((a, t) => a + (t.pnlUsd ?? 0), 0);
  for (const t of labClosed.sort((a, b) => (b.closedAt?.getTime() ?? 0) - (a.closedAt?.getTime() ?? 0)).slice(0, 24)) {
    recent.push({
      id: `closed:opt:${t.id}`,
      closed: true,
      category: "options" as any,
      source: "optionslab" as any,
      account: "Options (paper)",
      symbol: t.contract,
      name: `${t.underlying} ${t.side}`,
      side: "long" as const,
      size: `${t.qty} contract${t.qty === 1 ? "" : "s"}`,
      pnlUsd: t.pnlUsd,
      pnlPct: t.entryPrice ? ((t.pnlUsd ?? 0) / (t.entryPrice * 100 * t.qty)) * 100 : null,
      closedAt: t.closedAt,
      exitReason: t.exitReason,
    } as any);
  }

  const summary = summarize(trades, filter);
  res.json({
    filter,
    view,
    ...summary,
    today: {
      genesisfx: accountsToday,
      pumpfun: {
        mode: settings.mode,
        realizedSol: pumpRealizedSol,
        realizedUsd: solUsd !== null ? pumpRealizedSol * solUsd : null,
        closedTrades: closedToday.length,
      },
      optionslab: {
        realizedUsd: optRealized,
        closedTrades: labClosed.length,
        openPnlUsd: optOpenPnl,
        // The bot's own account (starting capital + closed P&L), plus open P&L.
        balanceUsd: cap ? cap.equity + optOpenPnl : null,
        startUsd: cap?.startUsd ?? null,
        alpacaEquityUsd: alpacaEquity,
      },
    },
    recent,
    // True when every GenesisFX account in this response came from the live
    // TradeLocker stream: the app then refreshes every few seconds (it costs
    // no broker requests).
    streaming: (accounts as AutotradeAccount[]).filter((a) => a.enabled).length > 0 && (accounts as AutotradeAccount[]).filter((a) => a.enabled).every((a) => streamsHub.account(a.brokerAccountId) !== null),
    solUsd,
    errors,
  });
});

// POST /api/admin/trades/:id/close — force-close one active trade at market.
// GenesisFX ids are "<accountId>:<positionId>"; pump.fun ids are the position id.
router.post("/:id/close", async (req: Request, res: Response) => {
  const id = String(req.params.id);
  const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
  if (id.startsWith("opt:")) {
    try {
      await forceCloseLabTrade(id.slice(4));
      res.json({ ok: true });
    } catch (err) {
      res.status(502).json({ error: `Alpaca didn't close it: ${errMsg(err)}` });
    }
    return;
  }
  if (id.includes(":")) {
    const [accountId, positionId] = id.split(":");
    const [acct] = await db.select().from(autotradeAccountsTable).where(eq(autotradeAccountsTable.id, accountId));
    if (!acct || !positionId) {
      res.status(404).json({ error: "Trade not found" });
      return;
    }
    if (acct.provider === "tradovate" && positionId.startsWith("tv")) {
      try {
        await tradovateClientFor(acct).closePosition(Number(acct.brokerAccountId), Number(positionId.slice(2)));
        await logEvent({ accountId: acct.id, kind: "manual_close", message: `Tradovate contract ${positionId.slice(2)} force-closed by admin${acct.environment === "live" ? " (LIVE)" : ""}` });
        res.json({ ok: true });
      } catch (err) {
        res.status(502).json({ error: `Tradovate didn't close it: ${errMsg(err)}. Close it in Tradovate if it's still open.` });
      }
      return;
    }
    try {
      const client = clientFor(acct);
      await client.closePosition(acct.brokerAccNum, positionId);
      await logEvent({ accountId: acct.id, kind: "manual_close", message: `Position ${positionId} force-closed by admin${acct.environment === "live" ? " (LIVE)" : ""}` });
      res.json({ ok: true });
    } catch (err) {
      res.status(502).json({ error: `TradeLocker didn't close it: ${errMsg(err)}. Close it in TradeLocker if it's still open.` });
    }
    return;
  }
  const [p] = await db.select().from(cryptoPositionsTable).where(eq(cryptoPositionsTable.id, id));
  if (!p || p.status !== "open") {
    res.status(404).json({ error: "Open position not found" });
    return;
  }
  try {
    await closeOne(p as CryptoPosition, "force-closed by admin");
    res.json({ ok: true });
  } catch (err) {
    res.status(502).json({ error: `Sell failed: ${errMsg(err)}` });
  }
});

export default router;
