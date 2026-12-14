// Stock bot (admin only): Robinhood Agentic Trading, strategy lanes on stocks.
// See services/stocks/stockBot.ts.

import { Router, type Request, type Response } from "express";
import { requireAuth, requireAdmin } from "../middlewares/requireAuth.js";
import { approveOrder, closePosition, declineOrder, getSettings, gradeLanes, saveSettings, startStockBot, stockOverview, autoAllowed } from "../services/stocks/stockBot.js";
import { liveGate } from "../services/stocks/stockRules.js";
import { db, stockPositionsTable } from "../lib/db.js";
import { and, eq } from "drizzle-orm";

const router = Router();
router.use(requireAuth, requireAdmin);
startStockBot();

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

// GET /api/admin/stocks — settings, lanes, positions, orders, paper record and live gate.
router.get("/", async (_req: Request, res: Response) => {
  try {
    res.json(await stockOverview());
  } catch (err) {
    res.status(500).json({ error: errMsg(err) });
  }
});

// PATCH /api/admin/stocks/settings — any StockSettings fields.
// Going LIVE needs { confirm: "LIVE" } and a passed paper record; auto approval needs STOCK_BOT_ALLOW_AUTO=true.
router.patch("/settings", async (req: Request, res: Response) => {
  const b = { ...(req.body ?? {}) };
  const cur = await getSettings();
  if (b.mode === "live" && cur.mode !== "live") {
    if (b.confirm !== "LIVE") return void res.status(400).json({ error: "Type LIVE to confirm trading real money in your Robinhood Agentic account." });
    const closed = await db.select().from(stockPositionsTable).where(and(eq(stockPositionsTable.mode, "paper"), eq(stockPositionsTable.status, "closed")));
    const gate = liveGate(closed as any);
    if (!gate.ready) return void res.status(400).json({ error: `LIVE stays locked until the paper record passes: ${gate.checks.filter((c) => !c.done).map((c) => `${c.label} ${c.value}`).join(", ")}.`, gate });
  }
  if (b.approval === "auto" && !autoAllowed()) return void res.status(400).json({ error: "Automatic LIVE buys need STOCK_BOT_ALLOW_AUTO=true in Railway. Stop exits are always automatic." });
  delete b.confirm;
  res.json({ settings: await saveSettings(b) });
});

// POST /api/admin/stocks/regrade — grade every lane now on Robinhood history (no trading).
router.post("/regrade", async (_req: Request, res: Response) => {
  try {
    res.json(await gradeLanes(await getSettings()));
  } catch (err) {
    res.status(500).json({ error: errMsg(err) });
  }
});

router.post("/orders/:id/approve", async (req: Request, res: Response) => {
  try {
    res.json({ order: await approveOrder(String(req.params.id)) });
  } catch (err) {
    res.status(400).json({ error: errMsg(err) });
  }
});

router.post("/orders/:id/decline", async (req: Request, res: Response) => {
  await declineOrder(String(req.params.id));
  res.json({ ok: true });
});

router.post("/positions/:id/close", async (req: Request, res: Response) => {
  try {
    res.json({ pnl: await closePosition(String(req.params.id)) });
  } catch (err) {
    res.status(400).json({ error: errMsg(err) });
  }
});

export default router;
