// A member's own Robinhood sign-in (per customer, stored apart from the owner's). Mounted at
// /api/member/robinhood. On by default (owner's decision, Dec 15); ROBINHOOD_MEMBERS_ENABLED=false turns
// it off. Sign-in and status only: nothing here places orders.

import { Router, type Request, type Response } from "express";
import { requireAuth } from "../middlewares/requireAuth.js";
import { logger } from "../lib/logger.js";
import { hasEncryptionKey } from "../lib/secretBox.js";
import { disconnect, finishConnect, loadConnection, memberKey, parsePastedCallback, startConnect } from "../services/robinhood/connection.js";

const router = Router();
router.use(requireAuth);

export const membersEnabled = () => process.env.ROBINHOOD_MEMBERS_ENABLED !== "false";
const keyOf = (req: Request) => memberKey(String((req as Request & { dbUser?: { id?: string | number } }).dbUser?.id ?? ""));
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));
/** Why a member's sign-in failed. The reason only: never the pasted address, its code or its state. */
const logFailure = (req: Request, step: string, reason: string) => logger.warn({ key: keyOf(req), step }, `[robinhood] member sign-in failed at ${step}: ${reason}`);

router.use((req: Request, res: Response, next) => {
  if (!membersEnabled()) {
    res.status(403).json({ error: "Robinhood for members isn't open yet." });
    return;
  }
  if (!(req as Request & { dbUser?: { id?: unknown } }).dbUser?.id) {
    res.status(401).json({ error: "Sign in first" });
    return;
  }
  next();
});

// GET /api/member/robinhood — this member's sign-in status.
router.get("/", async (req: Request, res: Response) => {
  const c = await loadConnection(keyOf(req));
  res.json({ connected: Boolean(c.tokenCiphertext), connectedAt: c.connectedAt, lastError: c.lastError });
});

// POST /api/member/robinhood/connect — Robinhood's sign-in URL (paste-back: localhost address).
router.post("/connect", async (req: Request, res: Response) => {
  if (!hasEncryptionKey()) {
    res.status(503).json({ error: "Sign-in isn't available right now." });
    return;
  }
  try {
    res.json({ url: await startConnect("paste", keyOf(req)) });
  } catch (err) {
    logFailure(req, "start", errMsg(err));
    res.status(400).json({ error: errMsg(err) });
  }
});

// POST /api/member/robinhood/connect/paste { url } — finish with the address the browser landed on.
router.post("/connect/paste", async (req: Request, res: Response) => {
  const p = parsePastedCallback(String(req.body?.url ?? ""));
  if ("error" in p) {
    logFailure(req, "paste", p.error);
    res.status(400).json({ error: p.error });
    return;
  }
  try {
    await finishConnect(p.state, p.code, keyOf(req));
    res.json({ ok: true });
  } catch (err) {
    logFailure(req, "finish", errMsg(err));
    res.status(400).json({ error: errMsg(err) });
  }
});

router.post("/disconnect", async (req: Request, res: Response) => {
  await disconnect(keyOf(req));
  res.json({ ok: true });
});

export default router;
