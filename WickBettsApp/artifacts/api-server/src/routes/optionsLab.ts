// Options lab (Alpaca paper; 0DTE, day-trade and swing lanes). Admin-only, at /api/admin/options-lab.

import { Router, type Request, type Response } from "express";
import { desc, eq } from "drizzle-orm";
import { db, optionLanesTable, optionPaperTradesTable, type OptionLane, type OptionPaperTrade } from "../lib/db.js";
import { requireAuth, requireAdmin } from "../middlewares/requireAuth.js";
import * as alpaca from "../services/alpaca/client.js";
import { backtestLanes, bestProvenLane, ensureSeeded, LAB, labStatus, liveReadiness, projectionFor, runLearn, startOptionsLab } from "../services/alpaca/lab.js";
import { STANDARDS } from "../services/options/liveReadiness.js";
import { clampParams, describeLane, HORIZON_LABEL, PROMOTION, type LaneParams } from "../services/alpaca/lanes.js";
import { groupOf, WATCH_GROUP_LABEL } from "../services/options/watchlist.js";

const router = Router();
startOptionsLab();
router.use(requireAuth, requireAdmin);

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
const STAGE_ORDER: Record<string, number> = { proven: 0, paper: 1, study: 2, retired: 3 };

// GET /api/admin/options-lab — status, lanes, recent paper trades.
router.get("/", async (_req: Request, res: Response) => {
  const st = labStatus();
  const account = st.configured ? await alpaca.account().catch((e) => ({ error: errMsg(e) })) : null;
  const lanes = ((await db.select().from(optionLanesTable)) as OptionLane[])
    .map((l) => ({ ...l, group: groupOf(l.underlying), params: clampParams(l.params as Partial<LaneParams>), label: describeLane(l.underlying, clampParams(l.params as Partial<LaneParams>)) }))
    .sort((a, b) => (STAGE_ORDER[a.stage] ?? 9) - (STAGE_ORDER[b.stage] ?? 9) || (b.score ?? 0) - (a.score ?? 0));
  const trades = (await db.select().from(optionPaperTradesTable).orderBy(desc(optionPaperTradesTable.openedAt)).limit(40)) as OptionPaperTrade[];
  res.json({ status: st, account, lanes, trades, best: await bestProvenLane("0dte"), bestBy: { day: await bestProvenLane("day"), swing: await bestProvenLane("swing") }, groups: WATCH_GROUP_LABEL, horizons: HORIZON_LABEL, readiness: await liveReadiness().catch(() => null), standards: STANDARDS, rules: { promotion: PROMOTION, lab: LAB } });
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

export default router;
