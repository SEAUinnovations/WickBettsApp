// Admin-only auto-trading API, mounted at /api/admin/autotrade.
// See docs/adr/0012-admin-autotrade.md. Every route is requireAuth +
// requireAdmin; members can't reach any of it. Broker passwords go in once,
// are encrypted, and are never sent back.

import { Router, type Request, type Response } from "express";
import { randomUUID } from "node:crypto";
import { desc, eq } from "drizzle-orm";
import {
  db,
  autotradeAccountsTable,
  autotradeStrategiesTable,
  autotradeEventsTable,
  type AutotradeAccount,
} from "../lib/db.js";
import { requireAuth, requireAdmin } from "../middlewares/requireAuth.js";
import { logger } from "../lib/logger.js";
import { encryptSecret, hasEncryptionKey } from "../lib/secretBox.js";
import { TradeLockerClient, type TlEnvironment } from "../services/autotrade/tradelocker.js";
import { validateRules, RISK_LIMITS } from "../services/autotrade/risk.js";
import { timeframeMs } from "../services/autotrade/strategy.js";
import {
  autotradeEnabled,
  liveTradingAllowed,
  forgetClient,
  haltAndFlatten,
  logEvent,
  runAutotradeTick,
} from "../services/autotrade/runner.js";

const router = Router();
router.use(requireAuth, requireAdmin);

const TIMEFRAMES = ["1m", "5m", "15m", "30m", "1H", "4H", "1D"] as const;

function publicAccount(a: AutotradeAccount) {
  const { passwordCiphertext: _omit, ...rest } = a;
  return rest;
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// GET /api/admin/autotrade — everything the admin screen needs in one call.
router.get("/", async (_req: Request, res: Response) => {
  const [accounts, strategies, events] = await Promise.all([
    db.select().from(autotradeAccountsTable).orderBy(autotradeAccountsTable.createdAt),
    db.select().from(autotradeStrategiesTable).orderBy(autotradeStrategiesTable.createdAt),
    db.select().from(autotradeEventsTable).orderBy(desc(autotradeEventsTable.createdAt)).limit(100),
  ]);
  res.json({
    runner: {
      enabled: autotradeEnabled(),
      allowLive: liveTradingAllowed(),
      encryptionKeySet: hasEncryptionKey(),
    },
    limits: RISK_LIMITS,
    timeframes: TIMEFRAMES,
    accounts: accounts.map(publicAccount),
    strategies,
    events: events.map(({ payload: _p, ...e }) => e),
  });
});

// POST /api/admin/autotrade/accounts
// Body: { label?, environment: "demo"|"live", server, email, password, brokerAccountId? }
// Logs in to verify the credentials. If the login has several trading
// accounts and none was picked, returns 409 with the list so the UI can ask.
router.post("/accounts", async (req: Request, res: Response) => {
  if (!hasEncryptionKey()) {
    res.status(503).json({ error: "Set AUTOTRADE_ENCRYPTION_KEY on the server before connecting an account." });
    return;
  }
  const { label, environment, server, email, password, brokerAccountId } = req.body ?? {};
  if (environment !== "demo" && environment !== "live") {
    res.status(400).json({ error: "environment must be demo or live" });
    return;
  }
  if (![server, email, password].every((v) => typeof v === "string" && v.trim())) {
    res.status(400).json({ error: "server, email and password are required" });
    return;
  }

  const client = new TradeLockerClient({
    environment: environment as TlEnvironment,
    server: server.trim(),
    email: email.trim(),
    password,
  });
  let accounts;
  try {
    await client.login();
    accounts = await client.listAccounts();
  } catch (err) {
    logger.warn({ err: errMsg(err) }, "[autotrade] TradeLocker login failed");
    res.status(400).json({ error: `Couldn't log in to TradeLocker: ${errMsg(err)}` });
    return;
  }
  if (accounts.length === 0) {
    res.status(400).json({ error: "That login has no trading accounts." });
    return;
  }

  const chosen =
    accounts.length === 1 && !brokerAccountId
      ? accounts[0]
      : accounts.find((a) => a.id === String(brokerAccountId ?? ""));
  if (!chosen) {
    res.status(409).json({ error: "Pick which trading account to use", choices: accounts });
    return;
  }

  const id = randomUUID();
  await db.insert(autotradeAccountsTable).values({
    id,
    provider: "tradelocker",
    label: (typeof label === "string" && label.trim()) || `GenesisFX ${environment} ${chosen.name}`,
    environment,
    server: server.trim(),
    email: email.trim(),
    passwordCiphertext: encryptSecret(password),
    brokerAccountId: chosen.id,
    brokerAccNum: chosen.accNum,
    currency: chosen.currency,
    enabled: false,
  });
  await logEvent({ accountId: id, kind: "connect", message: `Connected ${environment} account ${chosen.name} (bot off)` });
  const [row] = await db.select().from(autotradeAccountsTable).where(eq(autotradeAccountsTable.id, id));
  res.status(201).json({ account: publicAccount(row) });
});

// PATCH /api/admin/autotrade/accounts/:id — risk rules, label, on/off.
router.patch("/accounts/:id", async (req: Request, res: Response) => {
  const [acct] = await db.select().from(autotradeAccountsTable).where(eq(autotradeAccountsTable.id, req.params.id));
  if (!acct) {
    res.status(404).json({ error: "Account not found" });
    return;
  }
  const b = req.body ?? {};
  const num = (v: unknown, fallback: number) => (v === undefined ? fallback : Number(v));
  const next = {
    riskPerTradePct: num(b.riskPerTradePct, acct.riskPerTradePct),
    maxDailyLossPct: num(b.maxDailyLossPct, acct.maxDailyLossPct),
    maxOpenPositions: num(b.maxOpenPositions, acct.maxOpenPositions),
    maxTradesPerDay: num(b.maxTradesPerDay, acct.maxTradesPerDay),
    maxLotsPerOrder: num(b.maxLotsPerOrder, acct.maxLotsPerOrder),
    sessionStartUtc: typeof b.sessionStartUtc === "string" ? b.sessionStartUtc : acct.sessionStartUtc,
    sessionEndUtc: typeof b.sessionEndUtc === "string" ? b.sessionEndUtc : acct.sessionEndUtc,
  };
  const problems = validateRules(next);
  if (problems.length) {
    res.status(400).json({ error: problems.join(". ") });
    return;
  }
  const enabled = typeof b.enabled === "boolean" ? b.enabled : acct.enabled;
  if (enabled && !acct.enabled && acct.environment === "live" && !liveTradingAllowed()) {
    res.status(400).json({ error: "Live trading is off on the server (AUTOTRADE_ALLOW_LIVE). Use a demo account or turn it on in Railway." });
    return;
  }
  const label = typeof b.label === "string" && b.label.trim() ? b.label.trim() : acct.label;

  await db
    .update(autotradeAccountsTable)
    .set({ ...next, enabled, label, updatedAt: new Date() })
    .where(eq(autotradeAccountsTable.id, acct.id));
  if (enabled !== acct.enabled) {
    await logEvent({ accountId: acct.id, kind: enabled ? "resume" : "halt", message: enabled ? "Bot turned on" : "Bot turned off" });
  }
  const [row] = await db.select().from(autotradeAccountsTable).where(eq(autotradeAccountsTable.id, acct.id));
  res.json({ account: publicAccount(row) });
});

// POST /api/admin/autotrade/accounts/:id/flatten — panic button: turn the
// bot off, halt it, and close every open position on the account.
router.post("/accounts/:id/flatten", async (req: Request, res: Response) => {
  const [acct] = await db.select().from(autotradeAccountsTable).where(eq(autotradeAccountsTable.id, req.params.id));
  if (!acct) {
    res.status(404).json({ error: "Account not found" });
    return;
  }
  await db.update(autotradeAccountsTable).set({ enabled: false }).where(eq(autotradeAccountsTable.id, acct.id));
  try {
    await haltAndFlatten(acct, "Stopped and flattened by admin");
    res.json({ ok: true });
  } catch (err) {
    res.status(502).json({ error: `Bot stopped, but closing positions failed: ${errMsg(err)}. Close them in TradeLocker.` });
  }
});

// POST /api/admin/autotrade/accounts/:id/resume — clear a halt. Does not turn
// the bot on; that's a separate, deliberate toggle.
router.post("/accounts/:id/resume", async (req: Request, res: Response) => {
  const result = await db
    .update(autotradeAccountsTable)
    .set({ haltedReason: null, haltedAt: null, updatedAt: new Date() })
    .where(eq(autotradeAccountsTable.id, req.params.id))
    .returning({ id: autotradeAccountsTable.id });
  if (!result.length) {
    res.status(404).json({ error: "Account not found" });
    return;
  }
  await logEvent({ accountId: req.params.id, kind: "resume", message: "Halt cleared by admin" });
  res.json({ ok: true });
});

// DELETE /api/admin/autotrade/accounts/:id — removes the saved login,
// strategies and log. Does not close positions; flatten first if needed.
router.delete("/accounts/:id", async (req: Request, res: Response) => {
  forgetClient(req.params.id);
  await db.delete(autotradeAccountsTable).where(eq(autotradeAccountsTable.id, req.params.id));
  res.json({ ok: true });
});

// ── Strategies ───────────────────────────────────────────────────────────────

function parseStrategy(b: any, base?: Record<string, any>) {
  const pick = <T,>(k: string, conv: (v: any) => T): T => (b[k] === undefined ? base?.[k] : conv(b[k]));
  const s = {
    symbol: pick("symbol", (v) => String(v).trim().toUpperCase()),
    enabled: pick("enabled", Boolean),
    timeframe: pick("timeframe", String),
    fastPeriod: pick("fastPeriod", Number),
    slowPeriod: pick("slowPeriod", Number),
    trendPeriod: pick("trendPeriod", Number),
    atrPeriod: pick("atrPeriod", Number),
    stopAtrMultiple: pick("stopAtrMultiple", Number),
    rewardRiskRatio: pick("rewardRiskRatio", Number),
    direction: pick("direction", String),
    contractSize: pick("contractSize", Number),
  };
  const errs: string[] = [];
  const int = (v: any, lo: number, hi: number) => v === undefined || (Number.isInteger(v) && v >= lo && v <= hi);
  const real = (v: any, lo: number, hi: number) => v === undefined || (Number.isFinite(v) && v >= lo && v <= hi);
  if (s.symbol !== undefined && !/^[A-Z0-9._/-]{2,20}$/.test(s.symbol)) errs.push("Symbol looks invalid");
  if (s.timeframe !== undefined && (!TIMEFRAMES.includes(s.timeframe as any) || !timeframeMs(s.timeframe)))
    errs.push(`Timeframe must be one of ${TIMEFRAMES.join(", ")}`);
  if (!int(s.fastPeriod, 2, 200)) errs.push("Fast EMA must be 2–200");
  if (!int(s.slowPeriod, 3, 400)) errs.push("Slow EMA must be 3–400");
  if (!int(s.trendPeriod, 0, 400)) errs.push("Trend EMA must be 0 (off) or up to 400");
  if (!int(s.atrPeriod, 2, 100)) errs.push("ATR period must be 2–100");
  if (!real(s.stopAtrMultiple, 0.2, 10)) errs.push("Stop ATR multiple must be 0.2–10");
  if (!real(s.rewardRiskRatio, 0.5, 10)) errs.push("Reward:risk must be 0.5–10");
  if (s.direction !== undefined && !["both", "long", "short"].includes(s.direction)) errs.push("Direction must be both, long or short");
  if (!real(s.contractSize, 0.0001, 10_000_000)) errs.push("Contract size must be positive");
  const fast = s.fastPeriod ?? base?.fastPeriod;
  const slow = s.slowPeriod ?? base?.slowPeriod;
  if (fast !== undefined && slow !== undefined && fast >= slow) errs.push("Fast EMA must be shorter than slow EMA");
  return { s, errs };
}

// POST /api/admin/autotrade/strategies — { accountId, symbol, ...params }.
// Starts disabled.
router.post("/strategies", async (req: Request, res: Response) => {
  const b = req.body ?? {};
  const [acct] = await db.select().from(autotradeAccountsTable).where(eq(autotradeAccountsTable.id, String(b.accountId ?? "")));
  if (!acct) {
    res.status(404).json({ error: "Account not found" });
    return;
  }
  const { s, errs } = parseStrategy({ ...b, enabled: false });
  if (!s.symbol) errs.push("Symbol is required");
  if (errs.length) {
    res.status(400).json({ error: errs.join(". ") });
    return;
  }
  const clean = Object.fromEntries(Object.entries(s).filter(([, v]) => v !== undefined));
  const id = randomUUID();
  await db.insert(autotradeStrategiesTable).values({ id, accountId: acct.id, symbol: s.symbol!, ...clean });
  const [row] = await db.select().from(autotradeStrategiesTable).where(eq(autotradeStrategiesTable.id, id));
  res.status(201).json({ strategy: row });
});

router.patch("/strategies/:id", async (req: Request, res: Response) => {
  const [cur] = await db.select().from(autotradeStrategiesTable).where(eq(autotradeStrategiesTable.id, req.params.id));
  if (!cur) {
    res.status(404).json({ error: "Strategy not found" });
    return;
  }
  const { s, errs } = parseStrategy(req.body ?? {}, cur);
  if (errs.length) {
    res.status(400).json({ error: errs.join(". ") });
    return;
  }
  await db
    .update(autotradeStrategiesTable)
    .set({ ...s, updatedAt: new Date() })
    .where(eq(autotradeStrategiesTable.id, cur.id));
  const [row] = await db.select().from(autotradeStrategiesTable).where(eq(autotradeStrategiesTable.id, cur.id));
  res.json({ strategy: row });
});

router.delete("/strategies/:id", async (req: Request, res: Response) => {
  await db.delete(autotradeStrategiesTable).where(eq(autotradeStrategiesTable.id, req.params.id));
  res.json({ ok: true });
});

// POST /api/admin/autotrade/tick — run one pass now instead of waiting for
// the next minute. Same kill switches apply.
router.post("/tick", async (_req: Request, res: Response) => {
  if (!autotradeEnabled()) {
    res.status(400).json({ error: "AUTOTRADE_ENABLED is not true on the server" });
    return;
  }
  await runAutotradeTick();
  res.json({ ok: true });
});

export default router;
