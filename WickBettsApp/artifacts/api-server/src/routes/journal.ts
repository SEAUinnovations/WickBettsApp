// Trade journal: every closed trade from both bots with the why, grade, P&L,
// review and next step, plus per-day totals for the calendar.
// GET /api/admin/journal?from=ISO&to=ISO&tz=America/Chicago
// Admin-only (requireAuth + requireAdmin).

import { Router, type Request, type Response } from "express";
import { and, desc, eq, gte, lte } from "drizzle-orm";
import { db, autotradeAccountsTable, autotradeStrategiesTable, autotradeTradesTable, cryptoPositionsTable, optionPaperTradesTable } from "../lib/db.js";
import { requireAuth, requireAdmin } from "../middlewares/requireAuth.js";
import { EXITS } from "../services/crypto/strategy.js";
import { playbookByKey } from "../services/autotrade/pipeline.js";
import { dayTotals, gradeTrade, money, reviewTrade, type JournalEntry } from "../services/journal.js";
import { rollUp, type ClosedPnl } from "../services/pnlPeriods.js";
import { tradeStats } from "../services/tradeStats.js";
import { responseCache } from "../middlewares/responseCache.js";

const router = Router();
router.use(requireAuth, requireAdmin, responseCache());

function validTz(tz: unknown): string {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: String(tz) });
    return String(tz);
  } catch {
    return "America/Chicago";
  }
}

// GET /api/admin/journal/periods?tz=America/Chicago — realized P&L for today,
// this week, month, year and all time, every bot, demo/paper and live apart.
router.get("/periods", async (req: Request, res: Response) => {
  const tz = validTz(req.query.tz ?? "America/Chicago");
  const [accounts, fx, crypto] = await Promise.all([
    db.select({ id: autotradeAccountsTable.id, environment: autotradeAccountsTable.environment, provider: autotradeAccountsTable.provider }).from(autotradeAccountsTable),
    db.select({ accountId: autotradeTradesTable.accountId, pnl: autotradeTradesTable.pnl, currency: autotradeTradesTable.currency, closedAt: autotradeTradesTable.closedAt }).from(autotradeTradesTable),
    db
      .select({ closedAt: cryptoPositionsTable.closedAt, solOut: cryptoPositionsTable.solOut, entrySol: cryptoPositionsTable.entrySol, solUsdAtEntry: cryptoPositionsTable.solUsdAtEntry, mode: cryptoPositionsTable.mode })
      .from(cryptoPositionsTable)
      .where(eq(cryptoPositionsTable.status, "closed")),
  ]);
  const acct = new Map(accounts.map((a: any) => [a.id, a]));
  const rows: ClosedPnl[] = [];
  for (const t of fx as any[]) {
    const a = acct.get(t.accountId) as any;
    if (!t.closedAt) continue;
    rows.push({ closedAt: new Date(t.closedAt), pnlUsd: t.pnl !== null && (t.currency ?? "USD") === "USD" ? t.pnl : null, bot: a?.provider === "tradovate" ? "tradovate" : "genesisfx", live: a?.environment === "live" });
  }
  for (const p of crypto as any[]) {
    if (!p.closedAt) continue;
    rows.push({ closedAt: new Date(p.closedAt), pnlUsd: p.solUsdAtEntry ? (p.solOut - p.entrySol) * p.solUsdAtEntry : null, bot: "pumpfun", live: p.mode === "live" });
  }
  // Options lab paper trades (Alpaca paper) count as demo/paper.
  const lab = (await db.select({ closedAt: optionPaperTradesTable.closedAt, pnlUsd: optionPaperTradesTable.pnlUsd }).from(optionPaperTradesTable).where(eq(optionPaperTradesTable.status, "closed"))) as Array<{ closedAt: Date | null; pnlUsd: number | null }>;
  for (const t of lab) if (t.closedAt) rows.push({ closedAt: new Date(t.closedAt), pnlUsd: t.pnlUsd, bot: "optionslab", live: false });
  res.json({ tz, at: new Date().toISOString(), periods: rollUp(rows, new Date(), tz) });
});

router.get("/", async (req: Request, res: Response) => {
  const to = req.query.to ? new Date(String(req.query.to)) : new Date();
  const from = req.query.from ? new Date(String(req.query.from)) : new Date(to.getTime() - 45 * 86_400_000);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
    res.status(400).json({ error: "Bad from/to" });
    return;
  }
  const tz = validTz(req.query.tz ?? "America/Chicago");
  const entries: JournalEntry[] = [];

  // GenesisFX
  const [accounts, strategies, trades] = await Promise.all([
    db.select().from(autotradeAccountsTable),
    db.select({ id: autotradeStrategiesTable.id, playbook: autotradeStrategiesTable.playbook, type: autotradeStrategiesTable.type, timeframe: autotradeStrategiesTable.timeframe }).from(autotradeStrategiesTable),
    db
      .select()
      .from(autotradeTradesTable)
      .where(and(gte(autotradeTradesTable.closedAt, from), lte(autotradeTradesTable.closedAt, to)))
      .orderBy(desc(autotradeTradesTable.closedAt))
      .limit(1000),
  ]);
  const acctById = new Map(accounts.map((a: any) => [a.id, a]));
  const stratById = new Map(strategies.map((s: any) => [s.id, s]));
  for (const t of trades as any[]) {
    const a = acctById.get(t.accountId) as any;
    const st = t.strategyId ? (stratById.get(t.strategyId) as any) : null;
    const dir = t.side === "sell" ? -1 : 1;
    const r = t.risk && t.exitPrice !== null ? (dir * (t.exitPrice - t.entryPrice)) / t.risk : null;
    const mfeR = typeof t.meta?.mfeR === "number" ? t.meta.mfeR : null;
    const win = (t.pnl ?? (r ?? 0)) > 0;
    const holdMinutes = (new Date(t.closedAt).getTime() - new Date(t.openedAt).getTime()) / 60_000;
    const pnlUsd = t.pnl !== null && (t.currency ?? "USD") === "USD" ? t.pnl : null;
    const pnlText = money(t.pnl, "USD");
    const { review, next } = reviewTrade({ source: "genesisfx", r, mfeR, exitReason: t.exitReason ?? "closed", holdMinutes, pnlText, win, estimated: t.estimated });
    const pb = st?.playbook ? playbookByKey(st.playbook) : null;
    entries.push({
      id: t.id,
      source: "genesisfx",
      account: a?.label ?? "GenesisFX",
      live: a?.environment === "live",
      symbol: t.symbol ?? "?",
      name: t.symbol ?? "",
      side: t.side === "sell" ? "short" : "long",
      playbook: pb ? `${pb.name}${pb.name.includes("→") ? "" : ` · ${pb.timeframe}`}` : st ? `${st.type} ${st.timeframe}` : null,
      openedAt: new Date(t.openedAt).toISOString(),
      closedAt: new Date(t.closedAt).toISOString(),
      holdMinutes,
      entry: t.entryPrice,
      exit: t.exitPrice,
      stop: t.stopLoss,
      target: t.takeProfit,
      r: r === null ? null : Number(r.toFixed(2)),
      pnlUsd,
      pnlNative: t.pnl,
      pnlUnit: t.currency ?? "USD",
      exitReason: t.exitReason ?? "closed",
      estimated: t.estimated,
      why: String(t.why ?? "").split(" | ").filter(Boolean),
      grade: gradeTrade({ r, mfeR, exitReason: t.exitReason ?? "", win }),
      review,
      next,
    });
  }

  // pump.fun
  const positions = await db
    .select()
    .from(cryptoPositionsTable)
    .where(and(eq(cryptoPositionsTable.status, "closed"), gte(cryptoPositionsTable.closedAt, from), lte(cryptoPositionsTable.closedAt, to)))
    .orderBy(desc(cryptoPositionsTable.closedAt))
    .limit(1000);
  for (const p of positions as any[]) {
    const rule = EXITS[p.strategy as keyof typeof EXITS] ?? EXITS.new_launch;
    const pnlSol = p.solOut - p.entrySol;
    const risk = p.entrySol * (rule.stopPct / 100);
    const r = risk > 0 ? pnlSol / risk : null;
    const mfeR = p.entryPriceSol > 0 ? ((p.highPriceSol / p.entryPriceSol - 1) * 100) / rule.stopPct : null;
    const pnlUsd = p.solUsdAtEntry ? Number((pnlSol * p.solUsdAtEntry).toFixed(2)) : null;
    const win = pnlSol > 0;
    const holdMinutes = (new Date(p.closedAt).getTime() - new Date(p.openedAt).getTime()) / 60_000;
    const pnlText = `${money(pnlSol, "SOL")}${pnlUsd !== null ? ` (${money(pnlUsd)})` : ""}`;
    const exitReason = p.exitReason ?? "closed";
    const { review, next } = reviewTrade({ source: "pumpfun", r, mfeR, exitReason, holdMinutes, pnlText, win, estimated: false });
    const meta = (p.meta ?? {}) as any;
    const why = [
      ...(Array.isArray(meta.screen?.reasons) ? meta.screen.reasons : []),
      meta.specialist?.reason ? `Specialist: ${meta.specialist.reason}` : null,
      meta.context?.label ? `Market: ${meta.context.label}` : null,
    ].filter(Boolean) as string[];
    entries.push({
      id: p.id,
      source: "pumpfun",
      account: p.mode === "live" ? "Crypto · real SOL" : "Crypto · paper",
      live: p.mode === "live",
      symbol: p.symbol,
      name: p.name,
      side: "long",
      playbook: p.strategy === "new_launch" ? "New launch" : "Trending",
      openedAt: new Date(p.openedAt).toISOString(),
      closedAt: new Date(p.closedAt).toISOString(),
      holdMinutes,
      entry: p.entryPriceSol,
      exit: p.lastPriceSol,
      stop: p.entryPriceSol * (1 - rule.stopPct / 100),
      target: p.entryPriceSol * (1 + rule.tp2Pct / 100),
      r: r === null ? null : Number(r.toFixed(2)),
      pnlUsd,
      pnlNative: Number(pnlSol.toFixed(6)),
      pnlUnit: "SOL",
      exitReason,
      estimated: false,
      why,
      grade: gradeTrade({ r, mfeR, exitReason, win }),
      review,
      next,
    });
  }

  entries.sort((a, b) => b.closedAt.localeCompare(a.closedAt));

  // Statistics like the broker's dashboard: this range, and all time per account with deposits / withdrawals.
  const lotsById = new Map((trades as any[]).map((t) => [t.id, Number(t.lots) || 0]));
  const rangeStats = tradeStats(entries.map((e) => ({ pnl: e.pnlUsd, volume: lotsById.get(e.id) ?? null, closedAt: e.closedAt })));
  const allFx = (await db
    .select({ accountId: autotradeTradesTable.accountId, pnl: autotradeTradesTable.pnl, lots: autotradeTradesTable.lots, closedAt: autotradeTradesTable.closedAt })
    .from(autotradeTradesTable)) as Array<{ accountId: string; pnl: number | null; lots: number | null; closedAt: Date | null }>;
  const accountStats = (accounts as any[]).map((a) => ({
    accountId: a.id,
    account: a.label,
    live: a.environment === "live",
    stats: tradeStats(allFx.filter((t) => t.accountId === a.id && t.closedAt).map((t) => ({ pnl: t.pnl, volume: t.lots, closedAt: t.closedAt! }))),
    depositsUsd: a.depositsUsd ?? null,
    withdrawalsUsd: a.withdrawalsUsd ?? null,
    cashUsd: a.lastCashBalance ?? null,
    creditUsd: a.lastCredit ?? null,
  }));
  const days = dayTotals(entries, tz);
  const wins = entries.filter((e) => (e.pnlUsd ?? e.r ?? 0) > 0).length;
  const grades = Object.fromEntries((["A", "B", "C", "D", "F"] as const).map((g) => [g, entries.filter((e) => e.grade === g).length]));
  res.json({
    tz,
    from: from.toISOString(),
    to: to.toISOString(),
    entries,
    days,
    stats: rangeStats,
    accountStats,
    totals: {
      trades: entries.length,
      wins,
      pnlUsd: Number(entries.reduce((s, e) => s + (e.pnlUsd ?? 0), 0).toFixed(2)),
      grades,
    },
  });
});

export default router;
