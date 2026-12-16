// Robinhood Agentic Trading + the options desk. Mounted at /api/admin/robinhood.
// The OAuth callback is public (Robinhood redirects the browser there; the
// one-time state ties it to the admin who started it). Everything else is
// admin-only.

import { Router, type Request, type Response } from "express";
import { eq } from "drizzle-orm";
import { db, brokerConnectionsTable } from "../lib/db.js";
import { requireAuth, requireAdmin } from "../middlewares/requireAuth.js";
import { hasEncryptionKey } from "../lib/secretBox.js";
import { hasAnthropicKey } from "../lib/anthropic.js";
import { OWNER, disconnect, discoverTools, finishConnect, loadConnection, parsePastedCallback, rhRedirectUri, startConnect } from "../services/robinhood/connection.js";
import { autoAllowed, declineProposal, executeProposal, recentProposals, runOptionsDesk, settingsOf, startOptionsDesk } from "../services/robinhood/optionsAgents.js";
import { OPTION_RULES } from "../services/robinhood/greeks.js";
import { agenticStatus, readTool, toolCatalog, toolDetail } from "../services/robinhood/agentic.js";
import { deskState } from "../services/robinhood/codeDesk.js";
import { runZeroDteStudy, startZeroDteDesk, studyAllows } from "../services/robinhood/zeroDteDesk.js";
import { ZERO_DTE, type Study } from "../services/robinhood/zeroDte.js";
import { liveReadiness } from "../services/alpaca/lab.js";
import { STANDARDS } from "../services/options/liveReadiness.js";
import { responseCache } from "../middlewares/responseCache.js";

const router = Router();
startOptionsDesk();
startZeroDteDesk();

const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

function page(title: string, body: string, ok: boolean): string {
  const app = process.env.APP_ORIGIN || "https://wickbetts.app";
  const esc = (t: string) => t.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
  return `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title></head>
<body style="font-family:system-ui;background:#070B14;color:#E2E8F0;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0">
<div style="max-width:420px;padding:24px;border:1px solid ${ok ? "#22C55E" : "#EF4444"};border-radius:14px;text-align:center">
<h2 style="margin-top:0">${esc(title)}</h2><p>${esc(body)}</p>
<p><a style="color:#38BDF8" href="${esc(app)}/admin/autotrade">Back to the auto-trader</a></p><p style="color:#64748B;font-size:12px">You can close this tab.</p></div></body></html>`;
}

router.get("/oauth/callback", async (req: Request, res: Response) => {
  const code = String(req.query.code ?? "");
  const state = String(req.query.state ?? "");
  if (!code) {
    res.status(400).type("html").send(page("Robinhood sign-in cancelled", String(req.query.error_description ?? req.query.error ?? "No code came back."), false));
    return;
  }
  try {
    await finishConnect(state, code);
    const tools = await discoverTools().catch(() => null);
    res.type("html").send(page("Connected to Robinhood", `Your Agentic account is connected${tools ? ` (${tools.read.length} read tools, ${tools.order.length} order tools)` : ""}. The options desk is off until you turn it on.`, true));
  } catch (err) {
    res.status(400).type("html").send(page("Robinhood sign-in failed", errMsg(err), false));
  }
});

router.use(requireAuth, requireAdmin, responseCache());

// GET /api/admin/robinhood — connection, settings, last run, proposals.
router.get("/", async (_req: Request, res: Response) => {
  const c = await loadConnection();
  res.json({
    connected: Boolean(c.tokenCiphertext),
    connectedAt: c.connectedAt,
    lastError: c.lastError,
    redirectUri: rhRedirectUri(),
    tools: c.tools,
    settings: settingsOf(c.settings),
    autoAllowed: autoAllowed(),
    anthropicKeySet: hasAnthropicKey(),
    desk: deskState,
    lastRunAt: c.lastRunAt,
    lastRun: c.lastRun,
    rules: OPTION_RULES,
    // 0DTE is studied as SPX lanes in the options lab; the gate is the 0DTE live unlock.
    zeroDte: { rules: ZERO_DTE, study: null, gate: await liveReadiness().then((r) => ({ ok: r["0dte"].ready, why: r["0dte"].summary })).catch(() => ({ ok: false, why: "0DTE: live unlock not checked yet" })) },
    // Live unlock per horizon: the paper record on Alpaca against the standards.
    readiness: await liveReadiness().catch(() => null),
    standards: STANDARDS,
    proposals: await recentProposals(),
  });
});

// GET /api/admin/robinhood/agentic?force=1 — the Agentic account read straight from Robinhood:
// found or not, value, buying power, open option positions and their P&L (no AI involved).
router.get("/agentic", async (req: Request, res: Response) => {
  const c = await loadConnection();
  if (!c.tokenCiphertext) {
    res.json({ ok: false, error: "Robinhood isn't connected", checks: [], positions: [], openPnl: 0 });
    return;
  }
  res.json(await agenticStatus(req.query.force === "1"));
});

// GET /api/admin/robinhood/tools[?name=x] — Robinhood's tools with their arguments (or one tool's full
// description and schema), to check how they're used.
router.get("/tools", async (req: Request, res: Response) => {
  try {
    if (req.query.name) {
      res.json(await toolDetail(String(req.query.name)));
      return;
    }
    res.json({ tools: await toolCatalog() });
  } catch (err) {
    res.status(400).json({ error: errMsg(err) });
  }
});

// GET /api/admin/robinhood/read?tool=get_accounts&args={...} — raw output of a READ tool (diagnostics).
router.get("/read", async (req: Request, res: Response) => {
  try {
    const args = req.query.args ? JSON.parse(String(req.query.args)) : {};
    res.json({ result: await readTool(String(req.query.tool ?? ""), args) });
  } catch (err) {
    res.status(400).json({ error: errMsg(err) });
  }
});

router.post("/connect", async (req: Request, res: Response) => {
  if (!hasEncryptionKey()) {
    res.status(503).json({ error: "The server has no encryption key: set AUTOTRADE_ENCRYPTION_KEY (or CLERK_SECRET_KEY) in Railway." });
    return;
  }
  try {
    res.json({ url: await startConnect(req.body?.mode === "paste" ? "paste" : "web") });
  } catch (err) {
    res.status(400).json({ error: errMsg(err) });
  }
});

// POST /api/admin/robinhood/connect/paste { url } — finish a paste-back sign-in with the address
// Robinhood sent the browser to (http://localhost:8976/callback?code=…&state=…).
router.post("/connect/paste", async (req: Request, res: Response) => {
  const p = parsePastedCallback(String(req.body?.url ?? ""));
  if ("error" in p) {
    res.status(400).json({ error: p.error });
    return;
  }
  try {
    await finishConnect(p.state, p.code, OWNER);
    const tools = await discoverTools().catch(() => null);
    res.json({ ok: true, tools: tools ? { read: tools.read.length, order: tools.order.length } : null });
  } catch (err) {
    res.status(400).json({ error: errMsg(err) });
  }
});

router.post("/disconnect", async (_req: Request, res: Response) => {
  await disconnect();
  const c = await loadConnection();
  await db.update(brokerConnectionsTable).set({ settings: { ...settingsOf(c.settings), enabled: false } as any }).where(eq(brokerConnectionsTable.id, "robinhood"));
  res.json({ ok: true });
});

// PATCH /api/admin/robinhood/settings — { enabled?, mode?, maxPremiumUsd?, maxNewPerDay?, maxOpen?, confirm? }
router.patch("/settings", async (req: Request, res: Response) => {
  const c = await loadConnection();
  const cur = settingsOf(c.settings);
  const next = settingsOf({ ...cur, ...(req.body ?? {}), zeroDte: { ...cur.zeroDte, ...(req.body?.zeroDte ?? {}) } });
  if (next.mode === "auto" && settingsOf(c.settings).mode !== "auto") {
    if (!autoAllowed()) {
      res.status(400).json({ error: "Auto mode is switched off on the server: set ROBINHOOD_AGENT_ALLOW_AUTO=true in Railway first. Until then the desk proposes and you approve." });
      return;
    }
    const ready = await liveReadiness(true).catch(() => null);
    if (!ready || !Object.values(ready).some((r) => r.ready)) {
      res.status(400).json({ error: `Auto mode stays locked until at least one horizon's paper record meets the live standards. ${ready ? Object.values(ready).map((r) => r.summary).join(" ") : ""}`.trim() });
      return;
    }
    if (req.body?.confirm !== "LIVE") {
      res.status(400).json({ error: "Confirm auto mode: the desk will place real-money options orders without asking." });
      return;
    }
  }
  await db.update(brokerConnectionsTable).set({ settings: next as any, updatedAt: new Date() }).where(eq(brokerConnectionsTable.id, "robinhood"));
  res.json({ settings: next });
});

router.post("/run", async (_req: Request, res: Response) => {
  try {
    res.json({ summary: await runOptionsDesk("manual") });
  } catch (err) {
    res.status(400).json({ error: errMsg(err) });
  }
});

// POST /api/admin/robinhood/zero-dte/study — replay ~60 sessions of SPX 0DTE rules.
router.post("/zero-dte/study", async (_req: Request, res: Response) => {
  try {
    res.json({ study: await runZeroDteStudy() });
  } catch (err) {
    res.status(400).json({ error: errMsg(err) });
  }
});

router.post("/tools/refresh", async (_req: Request, res: Response) => {
  try {
    res.json({ tools: await discoverTools() });
  } catch (err) {
    res.status(400).json({ error: errMsg(err) });
  }
});

router.post("/proposals/:id/approve", async (req: Request, res: Response) => {
  try {
    res.json(await executeProposal(String(req.params.id)));
  } catch (err) {
    res.status(400).json({ error: errMsg(err) });
  }
});

router.post("/proposals/:id/decline", async (req: Request, res: Response) => {
  await declineProposal(String(req.params.id));
  res.json({ ok: true });
});

export default router;
