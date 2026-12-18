// Options lab (Alpaca paper; 0DTE, day-trade and swing lanes). Admin-only, at /api/admin/options-lab.

import { Router, type Request, type Response } from "express";
import { desc, eq } from "drizzle-orm";
import { db, optionLanesTable, optionPaperTradesTable, type OptionLane, type OptionPaperTrade } from "../lib/db.js";
import { requireAuth, requireAdmin } from "../middlewares/requireAuth.js";
import * as alpaca from "../services/alpaca/client.js";
import { backtestEvidence, estimateLane, backtestLanes, bestProvenLane, ensureSeeded, LAB, labStatus, liveReadiness, projectionFor, runLearn, startOptionsLab } from "../services/alpaca/lab.js";
import { STANDARDS } from "../services/options/liveReadiness.js";
import { clampParams, describeLane, HORIZON_LABEL, PROMOTION, STAGE_LABEL, type LaneParams } from "../services/alpaca/lanes.js";
import { defaultWatchlist, groupOf, OPTIONS_WATCHLIST, WATCH_GROUP_LABEL, watchlist, watchlistIsCustom } from "../services/options/watchlist.js";
import { affordability, estimateFor, labReport, loadBotWatchlist, saveBotWatchlist } from "../services/alpaca/lab.js";
import { responseCache } from "../middlewares/responseCache.js";

const router = Router();
startOptionsLab();
router.use(requireAuth, requireAdmin, responseCache());

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const STAGE_ORDER: Record<string, number> = { proven: 0, paper: 1, study: 2, retired: 3 };

// GET /api/admin/options-lab/watchlist — the bot watchlist (picked or built-in), the built-in groups to pick from,
// and which tickers have a trade open or a lane trading (for Bot World).
router.get("/watchlist", async (_req: Request, res: Response) => {
  await loadBotWatchlist().catch(() => undefined);
  const lanes = ((await db.select().from(optionLanesTable)) as OptionLane[]).filter((l) => l.stage === "paper" || l.stage === "proven");
  const open = ((await db.select().from(optionPaperTradesTable).where(eq(optionPaperTradesTable.status, "open"))) as OptionPaperTrade[]).map((t) => t.underlying);
  res.json({
    tickers: watchlist(),
    custom: watchlistIsCustom(),
    defaults: defaultWatchlist(),
    groups: Object.fromEntries(Object.entries(OPTIONS_WATCHLIST).map(([g, list]) => [g, { label: WATCH_GROUP_LABEL[g as keyof typeof WATCH_GROUP_LABEL], tickers: list }])),
    trading: [...new Set(lanes.map((l) => l.underlying))],
    open: [...new Set(open)],
    alwaysOn: ["SPX"],
  });
});

// GET /api/admin/options-lab/affordability?balance=500&refresh=1 — which tickers' options fit the balance
// (watchlist + sector names not on it), best first. No balance = the lab's paper capital.
router.get("/affordability", async (req: Request, res: Response) => {
  try {
    const balance = Number(req.query.balance);
    res.json(await affordability(Number.isFinite(balance) && balance > 0 ? balance : undefined, req.query.refresh === "1"));
  } catch (err) {
    res.status(500).json({ error: errMsg(err) });
  }
});

// PUT /api/admin/options-lab/watchlist { tickers: string[] } — save the pick (empty = back to the built-in list).
router.put("/watchlist", async (req: Request, res: Response) => {
  try {
    res.json(await saveBotWatchlist((req.body as { tickers?: unknown } | undefined)?.tickers));
  } catch (err) {
    res.status(500).json({ error: errMsg(err) });
  }
});

// GET /api/admin/options-lab — status, lanes, recent paper trades.
router.get("/", async (_req: Request, res: Response) => {
  const st = labStatus();
  const account = st.configured ? await alpaca.account().catch((e) => ({ error: errMsg(e) })) : null;
  const lanes = ((await db.select().from(optionLanesTable)) as OptionLane[])
    .map((l) => ({ ...l, group: groupOf(l.underlying), params: clampParams(l.params as Partial<LaneParams>), label: describeLane(l.underlying, clampParams(l.params as Partial<LaneParams>)) }))
    .sort((a, b) => (STAGE_ORDER[a.stage] ?? 9) - (STAGE_ORDER[b.stage] ?? 9) || (b.score ?? 0) - (a.score ?? 0));
  const trades = (await db.select().from(optionPaperTradesTable).orderBy(desc(optionPaperTradesTable.openedAt)).limit(40)) as OptionPaperTrade[];
  res.json({ status: st, account, lanes, trades, best: await bestProvenLane("0dte"), bestBy: { day: await bestProvenLane("day"), swing: await bestProvenLane("swing") }, groups: WATCH_GROUP_LABEL, horizons: HORIZON_LABEL, stageLabels: STAGE_LABEL, readiness: await liveReadiness().catch(() => null), standards: STANDARDS, rules: { promotion: PROMOTION, lab: LAB } });
});

// GET /api/admin/options-lab/report — the paper record as a performance report (Sharpe, Sortino, drawdown,
// streaks, t-statistic, Kelly), by horizon and by ticker, with each horizon's calibration.
router.get("/report", async (_req: Request, res: Response) => {
  try {
    res.json(await labReport());
  } catch (e) {
    res.status(500).json({ error: errMsg(e) });
  }
});

router.post("/learn", async (_req: Request, res: Response) => {
  try {
    res.json(await runLearn());
  } catch (err) {
    res.status(400).json({ error: errMsg(err) });
  }
});

router.post("/backtest", async (_req: Request, res: Response) => {
  try {
    await ensureSeeded();
    res.json({ lanes: await backtestLanes() });
  } catch (err) {
    res.status(400).json({ error: errMsg(err) });
  }
});

// GET /api/admin/options-lab/trades/:tradeId/estimate — "Estimate profits": the probability model
// projected over time for an open trade (P(take-profit), P(stop), hold value, expected P&L).
router.get("/trades/:tradeId/estimate", async (req: Request, res: Response) => {
  try {
    const e = await estimateFor(String(req.params.tradeId).replace(/^opt:/, ""));
    if (!e) {
      res.status(404).json({ error: "No open options trade with that id" });
      return;
    }
    res.json(e);
  } catch (err) {
    res.status(400).json({ error: errMsg(err) });
  }
});

// GET /api/admin/options-lab/projection/:tradeId — take-profit projection for the widget.
router.get("/projection/:tradeId", async (req: Request, res: Response) => {
  try {
    const p = await projectionFor(String(req.params.tradeId));
    if (!p) {
      res.status(404).json({ error: "No open paper trade with that id" });
      return;
    }
    res.json(p);
  } catch (err) {
    res.status(400).json({ error: errMsg(err) });
  }
});

router.post("/lanes/:id/retire", async (req: Request, res: Response) => {
  await db.update(optionLanesTable).set({ stage: "retired", note: "retired by you", updatedAt: new Date() }).where(eq(optionLanesTable.id, String(req.params.id)));
  res.json({ ok: true });
});

// GET /api/admin/options-lab/lanes/:id/evidence/:i — one backtest trade with the
// real option bars it was replayed on (proof behind the win/loss).
router.get("/lanes/:id/evidence/:i", async (req: Request, res: Response) => {
  try {
    const e = await backtestEvidence(String(req.params.id), Number(req.params.i));
    if (!e) {
      res.status(404).json({ error: "No such backtest trade" });
      return;
    }
    res.json(e);
  } catch (err) {
    res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET /api/admin/options-lab/lanes/:id/estimate — the contract this lane would buy now and its profit projection.
router.get("/lanes/:id/estimate", async (req: Request, res: Response) => {
  try {
    const e = await estimateLane(String(req.params.id));
    if (!e) {
      res.status(404).json({ error: "No such lane" });
      return;
    }
    res.json(e);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
