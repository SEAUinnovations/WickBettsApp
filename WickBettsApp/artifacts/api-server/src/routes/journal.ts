// Trade journal: every closed trade from both bots with the why, grade, P&L,
// review and next step, plus per-day totals for the calendar.
// GET /api/admin/journal?from=ISO&to=ISO&tz=America/Chicago
// Admin-only (requireAuth + requireAdmin).

import { Router, type Request, type Response } from "express";
import { randomUUID } from "node:crypto";
import { and, desc, eq, gte, inArray, lte } from "drizzle-orm";
import { db, autotradeAccountsTable, autotradeEventsTable, autotradeStrategiesTable, autotradeTradesTable, cryptoPositionsTable, optionPaperTradesTable } from "../lib/db.js";
import { buildSessionReview, type ReviewTrade } from "../services/sessionReview.js";
import { requireAuth, requireAdmin } from "../middlewares/requireAuth.js";
import { EXITS } from "../services/crypto/strategy.js";
import { playbookByKey } from "../services/autotrade/pipeline.js";
import { dayTotals, gradeTrade, money, reviewTrade, type JournalEntry } from "../services/journal.js";
import { rollUp, type ClosedPnl } from "../services/pnlPeriods.js";
import { tradeStats } from "../services/tradeStats.js";
import { drivers, EMOTIONS, journalCsv, parseReview, reviewOf } from "../services/tradeReview.js";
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
    const tradeReview = reviewOf(t.meta);
    const hand = /by hand/i.test(String(t.why ?? "")) || t.meta?.manual === true || t.meta?.hand === true || t.meta?.owner === "hand";
    entries.push({
      lots: t.lots ?? null,
      points: t.exitPrice !== null ? Number((dir * (t.exitPrice - t.entryPrice)).toPrecision(6)) : null,
      strategyTag: tradeReview?.strategy ?? (pb ? pb.name : hand ? "Opened by hand" : null),
      tradeReview,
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
    // Live: the broker's cash. Demo: the bot's own demo balance (its starting capital plus results), the
    // figure the Futures panel shows, not the demo broker account's full cash.
    cashUsd: a.environment === "live" ? (a.lastCashBalance ?? null) : (a.lastEquity ?? a.lastCashBalance ?? null),
    creditUsd: a.lastCredit ?? null,
  }));
  const days = dayTotals(entries, tz);

  // Deposits, withdrawals and internal transfers in range (kept apart from P&L), per day.
  const dayKey = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" });
  const flowRows = (await db
    .select({ id: autotradeEventsTable.id, accountId: autotradeEventsTable.accountId, payload: autotradeEventsTable.payload, at: autotradeEventsTable.createdAt })
    .from(autotradeEventsTable)
    .where(and(eq(autotradeEventsTable.kind, "cash_flow"), gte(autotradeEventsTable.createdAt, new Date(from.getTime() - 86_400_000)), lte(autotradeEventsTable.createdAt, to)))) as Array<{ id: string; accountId: string; payload: any; at: Date }>;
  const cashFlows = flowRows
    .filter((r) => r.payload && (r.payload.kind === "deposit" || r.payload.kind === "withdrawal") && !(r.payload.source === "manual" && r.payload.matched))
    .map((r) => {
      const a = acctById.get(r.accountId) as any;
      const at = new Date(r.payload.landedAt ?? r.at);
      return { id: r.id, at: at.toISOString(), day: dayKey.format(at), account: a?.label ?? "GenesisFX", live: a?.environment === "live", kind: r.payload.kind as "deposit" | "withdrawal", amount: Number(r.payload.amount), source: r.payload.source as "auto" | "manual", note: r.payload.note ?? null, waiting: r.payload.landed === false };
    })
    .filter((f) => new Date(f.at) >= from && new Date(f.at) <= to)
    .sort((a, b) => b.at.localeCompare(a.at));

  // Halts and resumes, for the session reviews.
  const haltRows = (await db
    .select({ accountId: autotradeEventsTable.accountId, kind: autotradeEventsTable.kind, message: autotradeEventsTable.message, at: autotradeEventsTable.createdAt })
    .from(autotradeEventsTable)
    .where(and(inArray(autotradeEventsTable.kind, ["halt", "resume"]), gte(autotradeEventsTable.createdAt, from), lte(autotradeEventsTable.createdAt, to)))) as Array<{ accountId: string; kind: "halt" | "resume"; message: string; at: Date }>;

  // Your own notes, one per day (latest wins).
  const noteRows = (await db
    .select({ payload: autotradeEventsTable.payload, at: autotradeEventsTable.createdAt })
    .from(autotradeEventsTable)
    .where(and(eq(autotradeEventsTable.kind, "journal_note"), gte(autotradeEventsTable.createdAt, new Date(from.getTime() - 3 * 86_400_000))))
    .orderBy(autotradeEventsTable.createdAt)) as Array<{ payload: any; at: Date }>;
  const notes: Record<string, { live: string; demo: string }> = {};
  for (const n of noteRows) if (n.payload?.date) notes[n.payload.date] = { ...(notes[n.payload.date] ?? { live: "", demo: "" }), [n.payload.env === "demo" ? "demo" : "live"]: String(n.payload.text ?? "") };

  // Daily session review, live and demo apart, for every day with trades, transfers or halts.
  const tradeById = new Map((trades as any[]).map((t) => [t.id, t]));
  const reviewTrades = new Map<string, ReviewTrade[]>();
  for (const e of entries) {
    const t = tradeById.get(e.id);
    const k = dayKey.format(new Date(e.closedAt));
    const rt: ReviewTrade = { account: e.account, live: e.live, symbol: e.symbol, pnlUsd: e.pnlUsd, r: e.r, holdMinutes: e.holdMinutes, exitReason: e.exitReason, hand: !!t && (/by hand/i.test(String(t.why ?? "")) || t.meta?.hand === true || t.meta?.owner === "hand"), adjust: !!t && t.side === "adjust", grade: e.grade };
    reviewTrades.set(k, [...(reviewTrades.get(k) ?? []), rt]);
  }
  const reviewDays = new Set<string>([...reviewTrades.keys(), ...cashFlows.map((f) => f.day), ...haltRows.map((h) => dayKey.format(new Date(h.at)))]);
  const reviews: Record<string, { live: ReturnType<typeof buildSessionReview>; demo: ReturnType<typeof buildSessionReview> }> = {};
  for (const d of reviewDays) {
    const evs = (live: boolean) =>
      haltRows
        .filter((h) => dayKey.format(new Date(h.at)) === d && ((acctById.get(h.accountId) as any)?.environment === "live") === live)
        .map((h) => ({ account: (acctById.get(h.accountId) as any)?.label ?? "GenesisFX", kind: h.kind, message: h.message }));
    const fl = cashFlows.filter((f) => f.day === d && !f.waiting).map((f) => ({ account: f.account, live: f.live, kind: f.kind, amount: f.amount }));
    reviews[d] = {
      live: buildSessionReview({ date: d, live: true, trades: reviewTrades.get(d) ?? [], flows: fl, events: evs(true) }),
      demo: buildSessionReview({ date: d, live: false, trades: reviewTrades.get(d) ?? [], flows: fl, events: evs(false) }),
    };
  }
  const wins = entries.filter((e) => (e.pnlUsd ?? e.r ?? 0) > 0).length;
  const grades = Object.fromEntries((["A", "B", "C", "D", "F"] as const).map((g) => [g, entries.filter((e) => e.grade === g).length]));
  res.json({
    tz,
    from: from.toISOString(),
    to: to.toISOString(),
    entries,
    // "What drove your trades" (GenesisFX-style): your emotion tags and strategies, by P&L.
    drivers: drivers(entries.map((e) => ({ pnlUsd: e.pnlUsd, strategyTag: e.strategyTag ?? null, tradeReview: e.tradeReview ?? null }))),
    emotionTags: EMOTIONS,
    days,
    stats: rangeStats,
    accountStats,
    cashFlows,
    reviews,
    notes,
    totals: {
      trades: entries.length,
      wins,
      pnlUsd: Number(entries.reduce((s, e) => s + (e.pnlUsd ?? 0), 0).toFixed(2)),
      grades,
    },
  });
});

// POST /api/admin/journal/trades/:id/review { emotions: string[], strategy?: string, note?: string }
// Your review of one closed GenesisFX trade (services/tradeReview.ts), stored on the trade.
router.post("/trades/:id/review", async (req: Request, res: Response) => {
  const parsed = parseReview(req.body);
  if (!parsed.ok) {
    res.status(400).json({ error: parsed.error });
    return;
  }
  const [t] = await db.select({ id: autotradeTradesTable.id, meta: autotradeTradesTable.meta }).from(autotradeTradesTable).where(eq(autotradeTradesTable.id, String(req.params.id))).limit(1);
  if (!t) {
    res.status(404).json({ error: "Trade not found" });
    return;
  }
  const meta = { ...((t.meta as Record<string, unknown> | null) ?? {}), review: parsed.review };
  await db.update(autotradeTradesTable).set({ meta } as any).where(eq(autotradeTradesTable.id, t.id));
  res.json({ ok: true, review: parsed.review });
});

// GET /api/admin/journal/export.csv?from&to&env=live|demo — closed GenesisFX positions with your reviews.
router.get("/export.csv", async (req: Request, res: Response) => {
  const to = req.query.to ? new Date(String(req.query.to)) : new Date();
  const from = req.query.from ? new Date(String(req.query.from)) : new Date(to.getTime() - 90 * 86_400_000);
  const env = req.query.env === "demo" ? "demo" : req.query.env === "live" ? "live" : null;
  const [accounts, trades] = await Promise.all([
    db.select().from(autotradeAccountsTable),
    db.select().from(autotradeTradesTable).where(and(gte(autotradeTradesTable.closedAt, from), lte(autotradeTradesTable.closedAt, to))).orderBy(desc(autotradeTradesTable.closedAt)).limit(5000),
  ]);
  const acctById = new Map((accounts as any[]).map((a) => [a.id, a]));
  const rows = (trades as any[])
    .filter((t) => t.side !== "adjust")
    .filter((t) => !env || ((acctById.get(t.accountId) as any)?.environment === "live") === (env === "live"))
    .map((t) => {
      const a = acctById.get(t.accountId) as any;
      const dir = t.side === "sell" ? -1 : 1;
      const rv = reviewOf(t.meta);
      return {
        closedAt: new Date(t.closedAt).toISOString(),
        openedAt: new Date(t.openedAt).toISOString(),
        account: a?.label ?? "",
        live: a?.environment === "live",
        symbol: t.symbol,
        side: t.side,
        lots: t.lots,
        entry: t.entryPrice,
        exit: t.exitPrice,
        stop: t.stopLoss,
        target: t.takeProfit,
        points: t.exitPrice !== null ? Number((dir * (t.exitPrice - t.entryPrice)).toPrecision(6)) : null,
        r: t.risk && t.exitPrice !== null ? Number(((dir * (t.exitPrice - t.entryPrice)) / t.risk).toFixed(2)) : null,
        pnlUsd: t.pnl,
        holdMinutes: Math.round((new Date(t.closedAt).getTime() - new Date(t.openedAt).getTime()) / 60_000),
        exitReason: t.exitReason,
        strategy: rv?.strategy ?? "",
        emotions: (rv?.emotions ?? []).join("; "),
        note: rv?.note ?? "",
      };
    });
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="wickbetts-journal-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send(journalCsv(rows));
});

// POST /api/admin/journal/notes { date: "YYYY-MM-DD", env: "live" | "demo", text } — your own note for a
// trading day, shown under that day's session review (the latest note wins).
router.post("/notes", async (req: Request, res: Response) => {
  const date = String(req.body?.date ?? "");
  const env = req.body?.env === "demo" ? "demo" : "live";
  const text = typeof req.body?.text === "string" ? req.body.text.slice(0, 4000) : "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    res.status(400).json({ error: "Bad date" });
    return;
  }
  const accounts = (await db.select({ id: autotradeAccountsTable.id, environment: autotradeAccountsTable.environment }).from(autotradeAccountsTable)) as Array<{ id: string; environment: string }>;
  const owner = accounts.find((a) => (env === "live" ? a.environment === "live" : a.environment !== "live")) ?? accounts[0];
  if (!owner) {
    res.status(400).json({ error: "Connect an account first" });
    return;
  }
  await db.insert(autotradeEventsTable).values({ id: randomUUID(), accountId: owner.id, kind: "journal_note", message: `Journal note for ${date}`, payload: { date, env, text } } as any);
  res.json({ ok: true });
});

export default router;
