// Admin-only auto-trading API, mounted at /api/admin/autotrade.
// See docs/adr/0012-admin-autotrade.md. Every route is requireAuth +
// requireAdmin; members can't reach any of it. Broker passwords go in once,
// are encrypted, and are never sent back.

import { approvalChartFor, approveTrade, listApprovals, skipTrade } from "../services/autotrade/tradeApprovals.js";
import { latestPictures, patternBookStats, pictureById, runVision, visionStatus } from "../services/autotrade/vision/visionAgent.js";
import { marketBoard } from "../services/marketBoard.js";
import { accountTradingEquity, balances, DEFAULT_START_USD, liveBalances, addCapital, parseLiveCapital, resetCapital } from "../services/capital.js";
import { accountFunds, openPnlOf } from "../services/autotrade/accountFunds.js";
import { currentCryptoContext } from "../services/crypto/cryptoRunner.js";
import * as alpaca from "../services/alpaca/client.js";
import { streamsHub } from "../services/autotrade/streams.js";
import { liveSnapshot } from "../services/autotrade/livePrices.js";
import { oandaStreamStatus } from "../services/autotrade/oandaStream.js";
import { breakouts, refreshBalance } from "../services/autotrade/runner.js";
import { cashFlowHistory, deleteCashFlow, editCashFlow, recordCashFlow } from "../services/autotrade/cashFlows.js";
import { deskSnapshot } from "../services/deskBus.js";
import { copyDemoToLive, HISTORY_DAYS, pipelineStatus, regradeSoon, syncLanesFromDemo } from "../services/autotrade/pipelineRunner.js";
import { GRADING, PLAYBOOKS, REAL_RULES, SETTLE, realStats } from "../services/autotrade/pipeline.js";
import { classifyLoginError, explainLoginError, loginAttempts, type LoginAttempt, type LoginFailure } from "../services/autotrade/connectLogin.js";
import { brokerPresets, findAccountByNumber, parseAccountNumber, presetLabelFor, serverOrDefault } from "../services/autotrade/brokerPresets.js";
import { Router, type Request, type Response } from "express";
import { randomUUID } from "node:crypto";
import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import {
  db,
  autotradeAccountsTable,
  autotradeStrategiesTable,
  autotradeEventsTable,
  autotradeTradesTable,
  autotradeBacktestsTable,
  type AutotradeAccount,
  type AutotradeStrategy,
} from "../lib/db.js";
import { requireAuth, requireAdmin } from "../middlewares/requireAuth.js";
import { alertRecipients, forgetMutedAccounts, sendAdminAlert } from "../utils/adminAlerts.js";
import { logger } from "../lib/logger.js";
import { encryptSecret, encryptionKeySource, hasEncryptionKey } from "../lib/secretBox.js";
import { hasAnthropicKey } from "../lib/anthropic.js";
import { dataSources, hourlyBars, usdPerJpy } from "../services/marketData.js";
import { TradeLockerClient, type TlEnvironment } from "../services/autotrade/tradelocker.js";
import { SMA_TFS, SMA_TF_MS, maConfluence, maSeries, maStateAt, smaGate, smaSettings } from "../services/autotrade/sma.js";
import { accountRiskPct, riskSimulation, validateRules, riskPreview, RISK_LIMITS } from "../services/autotrade/risk.js";
import { atr, closedBars, timeframeMs, DEFAULT_SMC_PARAMS, type Bar, type SmcParams } from "../services/autotrade/strategy.js";
import { ALLOWED_SYMBOLS, CRYPTO_SYMBOLS, INDEX_SYMBOLS, SYMBOL_SPECS, canonicalSymbol, trades247, type CanonSymbol } from "../services/autotrade/symbols.js";
import {
  blackoutAt,
  contextVerdict,
  highImpactEvents,
  indexTrendScores,
  intermarketVeto,
  scoreAt,
  symbolView,
} from "../services/autotrade/context.js";
import { runBacktest, BENCHMARK, type BacktestConfig } from "../services/autotrade/backtest.js";
import { orderPlanSections, type TradePlan } from "../services/autotrade/tradePlan.js";
import { STRATEGY_TYPES, effectiveRiskPct, evaluatorFor, resolveInstrument } from "../services/autotrade/execution.js";
import {
  fetchIntermarketSeries,
  intermarketAt,
  latestAnalystReports,
  latestContext,
  refreshContext,
  runAnalyst,
  seriesMapOf,
} from "../services/autotrade/contextAgents.js";
import { factorsOf, readRelationships } from "../services/autotrade/relationships.js";
import { latestSectorScan, publishIdea, runSectorScan } from "../services/autotrade/sectorScan.js";
import { tradeLockerStreamStatus } from "../services/autotrade/streams.js";
import { TradovateClient, tvAuthorizeUrl, tvExchangeCode, tvOauthConfig, type TvEnvironment } from "../services/autotrade/tradovate.js";
import { forgetTradovateClient } from "../services/autotrade/tradovateRunner.js";
import propFirmRouter, { setLucid } from "./propfirm.js";
import copyTradeRouter from "./copytrade.js";
import setupRouter from "./autotradeSetup.js";
import { invalidateCopy } from "../services/autotrade/copy/groups.js";
import { TERMS_REQUIRED, termsAccepted } from "../services/autotrade/terms.js";
import { PENDING_MS, pendingConnects, prunePending } from "../services/autotrade/connectPending.js";
import { databentoStatus } from "../services/autotrade/databento.js";
import { oandaStatus } from "../services/autotrade/oanda.js";
import { OFF_SESSION_MIN_WINRATE, activeSession, lossPeriodKey } from "../services/autotrade/sessions.js";
import { currentGoal, effectiveMultiplier, refreshMultiplier } from "../services/autotrade/goalsRunner.js";
import { GOAL_RULES, GOAL_WINDOWS, WINDOW_LABEL, maxAllowedMultiplier, weekStartNY, windowEnd, type GoalWindow } from "../services/autotrade/goals.js";
import { RISK_PROFILES, RISK_PROFILE_KEYS, profileOf } from "../services/autotrade/riskProfile.js";
import { riskStateOf } from "../services/autotrade/autoRisk.js";
import { SMALL_ACCOUNT } from "../services/autotrade/smallAccount.js";
import { SPRINT_STEPS, sprintStateOf } from "../services/autotrade/sprint.js";
import { latestSessionLevels } from "../services/autotrade/sessionStore.js";
import { handLimitStatus, handLockoutLimit } from "../services/autotrade/handLimit.js";
import { latestChartRead, readScreenshot } from "../services/autotrade/vision/chartRead.js";
import { imageFromDataUrl } from "../lib/anthropic.js";
import { boardFor } from "../services/autotrade/decisionBoard.js";
import { playbookByKey } from "../services/autotrade/pipeline.js";
import { manualStudy } from "../services/autotrade/manualEvidence.js";
import { autotradeGoalsTable, autotradeAnalystReportsTable, cryptoEventsTable, optionProposalsTable } from "../lib/db.js";
import { ANALYST_SLOTS } from "../services/autotrade/analyst.js";
import {
  agentSchedule,
  laneChecks,
  mtfTheses,
  autotradeEnabled,
  liveTradingAllowed,
  clientFor,
  contextBiasLookup,
  forgetClient,
  ensureDemoStarters,
  haltAndFlatten,
  logEvent,
  rulesOf,
  runAutotradeTick,
} from "../services/autotrade/runner.js";
import { responseCache } from "../middlewares/responseCache.js";

const router = Router();

// ── "Sign in with Tradovate" (OAuth) ────────────────────────────────────────
// start (admin) → Tradovate's sign-in page → this callback (public: Tradovate
// redirects the browser here; the one-time `state` ties it to the admin who
// started it) → accounts connected, token stored encrypted. Needs an OAuth app
// registered in Tradovate (Application Settings → API Access → OAuth
// Registration) and TRADOVATE_OAUTH_CLIENT_ID / _SECRET in Railway.
const oauthStates = new Map<string, { env: TvEnvironment; reconnect: string | null; label: string | null; userId: string; at: number }>();

/** Connect attempts per admin: at most 8 in 10 minutes (each tries the broker's login). */
const connectHits = new Map<string, number[]>();
function connectLimited(userId: string): boolean {
  const now = Date.now();
  const hits = (connectHits.get(userId) ?? []).filter((t) => now - t < 10 * 60_000);
  if (hits.length >= 8) {
    connectHits.set(userId, hits);
    return true;
  }
  hits.push(now);
  connectHits.set(userId, hits);
  return false;
}
const userIdOf = (req: Request) => String((req as { dbUser?: { id?: unknown } }).dbUser?.id ?? "");

function oauthPage(title: string, body: string, ok: boolean): string {
  const app = process.env.APP_ORIGIN || "https://wickbetts.app";
  const esc = (t: string) => t.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
  return `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title></head>
<body style="font-family:system-ui;background:#070B14;color:#E2E8F0;display:flex;min-height:100vh;align-items:center;justify-content:center;margin:0">
<div style="max-width:420px;padding:24px;border:1px solid ${ok ? "#22C55E" : "#EF4444"};border-radius:14px;text-align:center">
<h2 style="margin-top:0">${esc(title)}</h2><p>${esc(body)}</p>
<p><a style="color:#38BDF8" href="${esc(app)}/admin/autotrade">Back to the auto-trader</a></p><p style="color:#64748B;font-size:12px">You can close this tab.</p></div></body></html>`;
}

router.get("/tradovate/oauth/callback", async (req: Request, res: Response) => {
  const state = String(req.query.state ?? "");
  const code = String(req.query.code ?? "");
  const st = oauthStates.get(state);
  oauthStates.delete(state);
  if (!st || Date.now() - st.at > 15 * 60_000) {
    res.status(400).type("html").send(oauthPage("Sign-in link expired", "Start Sign in with Tradovate again from the app.", false));
    return;
  }
  if (!code) {
    res.status(400).type("html").send(oauthPage("Tradovate sign-in cancelled", String(req.query.error_description ?? req.query.error ?? "No code came back from Tradovate."), false));
    return;
  }
  try {
    const token = await tvExchangeCode(st.env, code);
    const session = encryptSecret(JSON.stringify(token));
    if (st.reconnect) {
      const [r0]: any[] = await db.select().from(autotradeAccountsTable).where(eq(autotradeAccountsTable.id, st.reconnect));
      await db
        .update(autotradeAccountsTable)
        .set({ sessionCiphertext: session, lastError: null, updatedAt: new Date() })
        .where(r0?.loginGroup ? eq((autotradeAccountsTable as any).loginGroup, r0.loginGroup) : eq(autotradeAccountsTable.id, st.reconnect));
      forgetTradovateClient(st.reconnect);
      await logEvent({ accountId: st.reconnect, kind: "connect", message: "Signed in to Tradovate again" });
      res.type("html").send(oauthPage("Signed in to Tradovate", "Your account is connected again. The bot keeps its settings.", true));
      return;
    }
    const tv = new TradovateClient({ environment: st.env, username: "", password: "", cid: 0, sec: "", token });
    const accounts = (await tv.listAccounts()).filter((a) => a.active !== false);
    const existing = (await db.select().from(autotradeAccountsTable)).filter((a: any) => a.provider === "tradovate" && a.environment === st.env);
    // Accounts already connected get the fresh sign-in now (and their sign-in group).
    const groups = new Set<string>();
    for (const a of accounts) {
      const prev: any = existing.find((r: any) => r.brokerAccountId === String(a.id));
      if (!prev) continue;
      if (prev.loginGroup) groups.add(prev.loginGroup);
      await db.update(autotradeAccountsTable).set({ sessionCiphertext: session, lastError: null, updatedAt: new Date() }).where(eq(autotradeAccountsTable.id, prev.id));
      forgetTradovateClient(prev.id);
    }
    prunePending();
    const id = randomUUID();
    pendingConnects.set(id, {
      id,
      userId: st.userId,
      env: st.env,
      label: st.label,
      tokenCiphertext: session,
      accounts: accounts.map((a) => {
        const prev: any = existing.find((r: any) => r.brokerAccountId === String(a.id));
        return { id: String(a.id), name: a.name, existingId: prev?.id ?? null, existingLabel: prev?.label ?? null };
      }),
      at: Date.now(),
    });
    const fresh = accounts.filter((a) => !existing.some((r: any) => r.brokerAccountId === String(a.id)));
    res
      .type("html")
      .send(
        oauthPage(
          "Signed in to Tradovate",
          fresh.length
            ? `Found ${accounts.length} account${accounts.length === 1 ? "" : "s"} (${fresh.length} new). Go back to the app: it asks which ones to add, which are Lucid accounts, and which the bot may trade. Nothing is added until you choose.`
            : "Your Tradovate accounts were already connected; the sign-in is refreshed. You can go back to the app.",
          true,
        ),
      );
  } catch (err) {
    res.status(400).type("html").send(oauthPage("Tradovate sign-in failed", errMsg(err), false));
  }
});

router.use(requireAuth, requireAdmin, responseCache());
// Prop firm bot (Lucid on Tradovate): setup, rule status, lanes.
router.use("/prop", propFirmRouter);
// Copy trading: leader account → follower accounts.
router.use("/copy", copyTradeRouter);
// First-time setup guides and the automated trading terms.
router.use("/setup", setupRouter);

// GET /api/admin/autotrade/connect/pending — finished Tradovate sign-ins waiting for account picks (this admin's only).
router.get("/connect/pending", (req: Request, res: Response) => {
  prunePending();
  const me = userIdOf(req);
  res.json({
    pending: [...pendingConnects.values()]
      .filter((p) => p.userId === me)
      .map((p) => ({ id: p.id, environment: p.env, label: p.label, at: p.at, expiresAt: p.at + PENDING_MS, accounts: p.accounts })),
  });
});

// POST /api/admin/autotrade/connect/pending/:id — { picks: [{ brokerAccountId, label?, trade?, prop?: { firm: "lucid", plan, phase, size, options? } }] }
// Adds the picked accounts (bot off unless trade is true and the terms are accepted), marks Lucid ones, drops the rest.
router.post("/connect/pending/:id", async (req: Request, res: Response) => {
  prunePending();
  const p = pendingConnects.get(String(req.params.id));
  if (!p || p.userId !== userIdOf(req)) {
    res.status(404).json({ error: "That sign-in expired (15 minutes). Tap Sign in with Tradovate again." });
    return;
  }
  const picks: any[] = Array.isArray(req.body?.picks) ? req.body.picks : [];
  const chosen = picks.filter((k) => p.accounts.some((a) => a.id === String(k?.brokerAccountId)));
  if (!chosen.length) {
    res.status(400).json({ error: "Pick at least one account to add" });
    return;
  }
  const accepted = await termsAccepted(userIdOf(req));
  const loginGroup = randomUUID();
  const added: string[] = [];
  const problems: string[] = [];
  for (const k of chosen) {
    const a = p.accounts.find((x) => x.id === String(k.brokerAccountId))!;
    let rowId = a.existingId;
    if (!rowId) {
      rowId = randomUUID();
      await db.insert(autotradeAccountsTable).values({
        id: rowId,
        provider: "tradovate",
        label: (typeof k.label === "string" && k.label.trim()) || (p.label ? `${p.label} ${a.name}` : `Tradovate ${p.env} ${a.name}`),
        environment: p.env,
        server: "tradovate",
        email: "oauth",
        passwordCiphertext: encryptSecret(""),
        sessionCiphertext: p.tokenCiphertext,
        brokerAccountId: a.id,
        brokerAccNum: a.name,
        currency: "USD",
        enabled: false,
        maxLotsPerOrder: 20,
        loginGroup,
      } as any);
      await logEvent({ accountId: rowId, kind: "connect", message: `Signed in with Tradovate: ${p.env} account ${a.name} connected (bot off)` });
    } else {
      await db.update(autotradeAccountsTable).set({ loginGroup, sessionCiphertext: p.tokenCiphertext, updatedAt: new Date() } as any).where(eq(autotradeAccountsTable.id, rowId));
      forgetTradovateClient(rowId);
    }
    const row = await loadAccount(rowId);
    if (!row) continue;
    if (k.prop && k.prop.firm === "lucid") {
      const r = await setLucid(row, k.prop);
      if (!r.ok) problems.push(`${a.name}: ${r.error}`);
    }
    if (k.trade === true) {
      if (!accepted) problems.push(`${a.name}: added with the bot off. ${TERMS_REQUIRED}`);
      else if (p.env === "live" && !liveTradingAllowed()) problems.push(`${a.name}: added with the bot off (live trading is off on the server: AUTOTRADE_ALLOW_LIVE)`);
      else {
        await db.update(autotradeAccountsTable).set({ enabled: true, updatedAt: new Date() }).where(eq(autotradeAccountsTable.id, rowId));
        await logEvent({ accountId: rowId, kind: "resume", message: "Bot turned on when connecting" });
      }
    }
    added.push(a.name);
  }
  pendingConnects.delete(p.id);
  invalidateCopy();
  res.json({ ok: true, added, problems });
});

// DELETE /api/admin/autotrade/connect/pending/:id — cancel: nothing is added and the sign-in is forgotten.
router.delete("/connect/pending/:id", (req: Request, res: Response) => {
  const p = pendingConnects.get(String(req.params.id));
  if (p && p.userId === userIdOf(req)) pendingConnects.delete(p.id);
  res.json({ ok: true });
});

// GET /api/admin/autotrade/tradovate/oauth/config — is "Sign in with Tradovate" set up?
router.get("/tradovate/oauth/config", (_req: Request, res: Response) => {
  const c = tvOauthConfig();
  res.json({ configured: c.configured, redirectUri: c.redirectUri, clientIdSet: Boolean(c.clientId), secretSet: Boolean(c.clientSecret) });
});

// POST /api/admin/autotrade/tradovate/oauth/start — { environment, accountId?, label? } → { url }
router.post("/tradovate/oauth/start", (req: Request, res: Response) => {
  const c = tvOauthConfig();
  if (!c.configured) {
    res.status(400).json({ error: "Sign in with Tradovate isn't set up yet: register an OAuth app in Tradovate (Application Settings → API Access → OAuth Registration) with the redirect URI shown, then add TRADOVATE_OAUTH_CLIENT_ID and TRADOVATE_OAUTH_CLIENT_SECRET in Railway.", redirectUri: c.redirectUri });
    return;
  }
  if (!hasEncryptionKey()) {
    res.status(503).json({ error: "The server has no encryption key: set AUTOTRADE_ENCRYPTION_KEY (or CLERK_SECRET_KEY) in Railway." });
    return;
  }
  if (connectLimited(userIdOf(req))) {
    res.status(429).json({ error: "Too many connect attempts. Wait a few minutes and try again." });
    return;
  }
  // Prop accounts (Lucid and other firms) live in Tradovate's demo environment.
  const env: TvEnvironment = req.body?.environment === "live" ? "live" : "demo";
  const state = randomUUID();
  for (const [k, v] of oauthStates) if (Date.now() - v.at > 15 * 60_000) oauthStates.delete(k);
  oauthStates.set(state, { env, reconnect: typeof req.body?.accountId === "string" ? req.body.accountId : null, label: typeof req.body?.label === "string" && req.body.label.trim() ? req.body.label.trim() : null, userId: userIdOf(req), at: Date.now() });
  res.json({ url: tvAuthorizeUrl(c.clientId!, c.redirectUri!, state) });
});

// POST /api/admin/autotrade/accounts/:id/tradovate/signout — bot off, sign-in forgotten. Positions stay as they are.
router.post("/accounts/:id/tradovate/signout", async (req: Request, res: Response) => {
  const id = String(req.params.id);
  const [acct] = await db.select().from(autotradeAccountsTable).where(eq(autotradeAccountsTable.id, id));
  if (!acct || acct.provider !== "tradovate") {
    res.status(404).json({ error: "Tradovate account not found" });
    return;
  }
  // One sign-in covers every account it connected: signing out ends it for all of them.
  const group = (acct as { loginGroup?: string | null }).loginGroup ?? null;
  const rows = group ? ((await db.select().from(autotradeAccountsTable)) as any[]).filter((r) => r.loginGroup === group) : [acct];
  for (const r of rows) {
    await db.update(autotradeAccountsTable).set({ enabled: false, sessionCiphertext: null, lastError: "Signed out of Tradovate", updatedAt: new Date() }).where(eq(autotradeAccountsTable.id, r.id));
    await logEvent({ accountId: r.id, kind: "halt", message: "Signed out of Tradovate: bot off. Open positions keep their broker-side stop and target." });
  }
  forgetTradovateClient(id);
  res.json({ ok: true });
});

const TIMEFRAMES = ["1m", "5m", "15m", "30m", "1H", "4H", "1D"] as const;
const DAY = 86_400_000;
const HOUR = 3_600_000;

function publicAccount(a: AutotradeAccount) {
  const { passwordCiphertext: _omit, sessionCiphertext: _session, apiSecretCiphertext: _secret, ...rest } = a;
  return { ...rest, handLimit: a.provider === "tradelocker" ? handLimitStatus(a.id, new Date(), handLockoutLimit((a as { riskState?: unknown }).riskState)) : null };
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

async function loadAccount(id: string) {
  const [a] = await db.select().from(autotradeAccountsTable).where(eq(autotradeAccountsTable.id, id));
  return a ?? null;
}

async function loadStrategy(id: string) {
  const [s] = await db.select().from(autotradeStrategiesTable).where(eq(autotradeStrategiesTable.id, id));
  return s ?? null;
}

// GET /api/admin/autotrade — everything the admin screen needs in one call.
router.get("/", async (_req: Request, res: Response) => {
  const [accounts, strategies, events, backtests] = await Promise.all([
    db.select().from(autotradeAccountsTable).orderBy(autotradeAccountsTable.createdAt),
    db.select().from(autotradeStrategiesTable).orderBy(autotradeStrategiesTable.createdAt),
    db.select().from(autotradeEventsTable).orderBy(desc(autotradeEventsTable.createdAt)).limit(100),
    db.select().from(autotradeBacktestsTable).orderBy(desc(autotradeBacktestsTable.createdAt)).limit(50),
  ]);
  // Newest backtest per strategy, without the bulky trade list.
  const latestBacktest: Record<string, unknown> = {};
  for (const b of backtests) {
    if (latestBacktest[b.strategyId]) continue;
    const { trades: _t, ...summary } = (b.result ?? {}) as Record<string, unknown>;
    latestBacktest[b.strategyId] = { id: b.id, pass: b.pass, createdAt: b.createdAt, config: b.config, result: summary };
  }
  res.json({
    runner: {
      enabled: autotradeEnabled(),
      allowLive: liveTradingAllowed(),
      encryptionKeySet: hasEncryptionKey(),
      encryptionKeySource: encryptionKeySource(),
      anthropicKeySet: hasAnthropicKey(),
      lastMarketTickAt: agentSchedule.lastMarketTickAt,
      lastMarketError: agentSchedule.lastMarketError,
    },
    marketData: dataSources(),
    limits: RISK_LIMITS,
    riskProfiles: RISK_PROFILE_KEYS.map((key) => ({ key, ...RISK_PROFILES[key] })),
    benchmark: BENCHMARK,
    timeframes: TIMEFRAMES,
    symbols: ALLOWED_SYMBOLS.map((s) => ({ symbol: s, ...SYMBOL_SPECS[s] })),
    strategyTypes: STRATEGY_TYPES,
    smcDefaults: DEFAULT_SMC_PARAMS,
    accounts: accounts.map(publicAccount),
    strategies,
    latestBacktest,
    context: latestContext(),
    analyst: await latestAnalystReports(),
    sectorScan: await latestSectorScan(),
    alerts: await alertStatus(),
    events: events.map(({ payload: _p, ...e }) => e),
  });
});

async function alertStatus() {
  try {
    const r = await alertRecipients();
    return {
      emailConfigured: Boolean(process.env.RESEND_API_KEY),
      expoAccessTokenSet: Boolean(process.env.EXPO_ACCESS_TOKEN),
      admins: r.admins,
      adminDevices: r.pushTokens.length,
      emailRecipients: r.emails.length,
      demoOrderAlerts: process.env.AUTOTRADE_ALERT_DEMO_ORDERS !== "false",
      dailyBriefAlerts: process.env.AUTOTRADE_ALERT_DAILY_BRIEF !== "false",
    };
  } catch {
    return null;
  }
}

// POST /api/admin/autotrade/alerts/test — { level?: "critical"|"warning"|"info" }.
// Sends a real alert through every channel and reports what was delivered.
/** Made-up order for the test email. */
const SAMPLE_PLAN: TradePlan = {
  account: "SAMPLE (no order placed)",
  live: false,
  symbol: "XAUUSD",
  side: "buy",
  lots: 0.05,
  currency: "USD",
  entry: 2650,
  stopLoss: 2640,
  takeProfit: 2670,
  equity: 10_000,
  riskAmount: 50,
  strategy: { label: "Support/resistance + fair value gap + RSI confluence", timeframe: "15m", reason: "Sample: bullish gap retest at support with RSI turning up." },
  levels: { support: [2641.5], resistance: [2662, 2675] },
  context: {
    bias: 0.42,
    confidence: 0.8,
    drivers: ["sample: dollar falling", "sample: yields down"],
    sizeNote: "context bias +0.42: full size",
    intermarket: { vix: 14.2, vixChange24hPct: -3.1, dollarIndex: 103.4, dollarChange24hPct: -0.4, yield10y: 4.12, yieldChange5dBps: -9 },
    relationships: [{ label: "Dollar ↔ gold", status: "holding" }],
    analyst: {
      at: Date.now(),
      regime: "Sample regime",
      bias: 0.5,
      confidence: 0.7,
      rationale: "Sample analyst rationale.",
      keyLevels: "2645, 2662, 2675",
      plan: { direction: "long", entryLow: 2645, entryHigh: 2652, stop: 2638, target1: 2662, target2: 2675 },
    },
    nextEvent: null,
  },
};

router.post("/alerts/test", async (req: Request, res: Response) => {
  const level = ["critical", "warning", "info"].includes(req.body?.level) ? req.body.level : "warning";
  const delivery = await sendAdminAlert({
    level,
    title: "Test alert",
    body: `If you can read this, ${level} auto-trader alerts reach you on this channel.`,
    details: [
      "Sent from the auto-trader screen's \"Send test alert\" button.",
      "Below is a SAMPLE trade plan (made-up numbers, no order was placed) so you can see what order emails look like.",
    ],
    sections: orderPlanSections(SAMPLE_PLAN),
    force: true,
  });
  res.json({ delivery, status: await alertStatus() });
});

// ── Accounts ────────────────────────────────────────────────────────────────

// POST /api/admin/autotrade/accounts
// Body: { label?, environment: "demo"|"live", server, email, password, brokerAccountId? }
// Logs in to verify the credentials. If the login has several trading
// accounts and none was picked, returns 409 with the list so the UI can ask.
// POST /api/admin/autotrade/accounts/tradovate — { environment, username,
// password, cid, sec, accountName?, label? }. Checks the login with Tradovate,
// picks the account, and stores the password and API secret encrypted. The
// bot starts OFF; trading futures data needs DATABENTO_API_KEY.
router.post("/accounts/tradovate", async (req: Request, res: Response) => {
  if (!hasEncryptionKey()) {
    res.status(503).json({ error: "The server has no encryption key: set AUTOTRADE_ENCRYPTION_KEY (or CLERK_SECRET_KEY) in Railway." });
    return;
  }
  const b = req.body ?? {};
  const environment = b.environment === "live" ? "live" : b.environment === "demo" ? "demo" : null;
  const username = typeof b.username === "string" ? b.username.trim() : "";
  const password = typeof b.password === "string" ? b.password : "";
  const cid = Number(b.cid);
  const sec = typeof b.sec === "string" ? b.sec.trim() : "";
  if (!environment || !username || !password || !Number.isFinite(cid) || cid <= 0 || !sec) {
    res.status(400).json({ error: "Pick demo or live and fill in username, password, API key ID (cid) and API secret." });
    return;
  }
  const client = new TradovateClient({ environment, username, password, cid, sec });
  let accounts: Awaited<ReturnType<TradovateClient["listAccounts"]>>;
  try {
    accounts = await client.listAccounts();
  } catch (err) {
    res.status(400).json({ error: errMsg(err) });
    return;
  }
  const wanted = typeof b.accountName === "string" && b.accountName.trim() ? b.accountName.trim() : null;
  const chosen = (wanted ? accounts.find((a) => a.name === wanted) : null) ?? accounts.find((a) => a.active !== false) ?? accounts[0];
  if (!chosen) {
    res.status(400).json({ error: "That Tradovate login has no accounts." });
    return;
  }
  const id = randomUUID();
  await db.insert(autotradeAccountsTable).values({
    id,
    provider: "tradovate",
    label: (typeof b.label === "string" && b.label.trim()) || `Tradovate ${environment} ${chosen.name}`,
    environment,
    server: "tradovate",
    email: username,
    passwordCiphertext: encryptSecret(password),
    apiKeyId: String(cid),
    apiSecretCiphertext: encryptSecret(sec),
    brokerAccountId: String(chosen.id),
    brokerAccNum: chosen.name,
    currency: "USD",
    enabled: false,
    // Micro futures: whole contracts; the risk % sizes, this only caps a runaway order.
    maxLotsPerOrder: 20,
  } as any);
  await logEvent({ accountId: id, kind: "connect", message: `Connected Tradovate ${environment} account ${chosen.name} (bot off). Trades CME micros (MNQ, MES, MYM, MGC, SIL) on Databento futures data.` });
  const [row] = await db.select().from(autotradeAccountsTable).where(eq(autotradeAccountsTable.id, id));
  res.status(201).json({ account: publicAccount(row), accounts: accounts.map((a) => a.name), databento: Boolean(process.env.DATABENTO_API_KEY?.trim()) });
});

// GET /api/admin/autotrade/presets — GenesisFX server (GenFX), affiliate signup
// link, and the owner's WICKBOT live account, for the connect form.
router.get("/presets", (_req: Request, res: Response) => {
  res.json(brokerPresets());
});

router.post("/accounts", async (req: Request, res: Response) => {
  if (!hasEncryptionKey()) {
    res.status(503).json({ error: "The server has no encryption key: set AUTOTRADE_ENCRYPTION_KEY (or CLERK_SECRET_KEY) in Railway." });
    return;
  }
  const { label, email, password, brokerAccountId, accountNumber } = req.body ?? {};
  // GenesisFX is the TradeLocker broker we connect: a blank server means GenFX.
  const server = serverOrDefault(req.body?.server);
  // An account number like "L#931145" also tells us live vs demo when the mode wasn't picked.
  const environment = req.body?.environment ?? parseAccountNumber(accountNumber)?.environment ?? undefined;
  if (environment !== "demo" && environment !== "live") {
    res.status(400).json({ error: "environment must be demo or live" });
    return;
  }
  if (![email, password].every((v) => typeof v === "string" && v.trim())) {
    res.status(400).json({ error: "email and password are required" });
    return;
  }
  if (connectLimited(userIdOf(req))) {
    res.status(429).json({ error: "Too many connect attempts. Wait a few minutes and try again (TradeLocker also limits logins)." });
    return;
  }

  // Try the details as typed, then a few safe variations (server case,
  // pasted spaces, the other environment) so one small slip doesn't block
  // the connect. Stops early on anything that isn't a rejected login.
  let accounts: Awaited<ReturnType<TradeLockerClient["listAccounts"]>> | null = null;
  let used: LoginAttempt | null = null;
  let firstFailure: { kind: LoginFailure; raw: string } | null = null;
  for (const attempt of loginAttempts(environment, server, password)) {
    const client = new TradeLockerClient({ environment: attempt.environment, server: attempt.server, email: email.trim(), password: attempt.password });
    try {
      await client.login();
      accounts = await client.listAccounts();
      used = attempt;
      break;
    } catch (err) {
      const kind = classifyLoginError(err);
      logger.warn(`[autotrade] TradeLocker login failed (${attempt.environment}, server "${attempt.server}"): ${kind}: ${errMsg(err)}`);
      if (!firstFailure) firstFailure = { kind, raw: errMsg(err) };
      if (kind === "blocked" || kind === "rate_limited" || kind === "network") break;
    }
  }
  if (!accounts || !used) {
    const f = firstFailure ?? { kind: "other" as LoginFailure, raw: "no response" };
    res.status(400).json({ error: explainLoginError(f.kind, server.trim(), environment, f.raw), reason: f.kind });
    return;
  }
  if (used.environment !== environment) {
    res.status(400).json({
      error: `That login works, but it's a ${used.environment.toUpperCase()} account. Pick "${used.environment === "demo" ? "Demo" : "Live"}" at the top and connect again.`,
      reason: "environment",
    });
    return;
  }
  if (accounts.length === 0) {
    res.status(400).json({ error: "That login has no trading accounts." });
    return;
  }

  // Which of this login's accounts to add (several at once), and which the bot may trade.
  const existing = ((await db.select().from(autotradeAccountsTable)) as AutotradeAccount[]).filter(
    (r) => r.provider === "tradelocker" && r.environment === environment && r.server.toLowerCase() === used!.server.toLowerCase() && r.email.toLowerCase() === email.trim().toLowerCase(),
  );
  // Typed account number (e.g. L#931145) picks that account straight away.
  const byNumber = accountNumber ? findAccountByNumber(accounts, accountNumber) : null;
  if (accountNumber && !byNumber && !Array.isArray(req.body?.brokerAccountIds)) {
    res.status(409).json({
      error: `Account ${String(accountNumber).trim()} isn't on this login. Pick from the accounts it has.`,
      choices: accounts.map((a) => ({ ...a, connected: existing.some((r) => r.brokerAccountId === a.id) })),
    });
    return;
  }
  const ids: string[] = Array.isArray(req.body?.brokerAccountIds)
    ? req.body.brokerAccountIds.map(String)
    : byNumber
      ? [byNumber.id]
      : brokerAccountId
        ? [String(brokerAccountId)]
        : accounts.length === 1
          ? [accounts[0]!.id]
          : [];
  const picked = accounts.filter((a) => ids.includes(a.id));
  if (!picked.length) {
    res.status(409).json({ error: "Pick which trading accounts to add", choices: accounts.map((a) => ({ ...a, connected: existing.some((r) => r.brokerAccountId === a.id) })) });
    return;
  }
  // Without a list, a single picked demo account trades right away (as before); live never starts on its own.
  const tradeIds: string[] = Array.isArray(req.body?.tradeIds) ? req.body.tradeIds.map(String) : environment === "demo" ? picked.map((a) => a.id) : [];
  const accepted = await termsAccepted(userIdOf(req));
  const loginGroup = (existing.find((r) => (r as { loginGroup?: string | null }).loginGroup) as { loginGroup?: string | null } | undefined)?.loginGroup ?? randomUUID();
  const added: AutotradeAccount[] = [];
  const notes: string[] = used.note ? [used.note] : [];
  for (const chosen of picked) {
    if (existing.some((r) => r.brokerAccountId === chosen.id)) {
      notes.push(`${chosen.name} was already connected`);
      continue;
    }
    const id = randomUUID();
    const trade = tradeIds.includes(chosen.id) && environment === "demo";
    await db.insert(autotradeAccountsTable).values({
      id,
      provider: "tradelocker",
      label:
        presetLabelFor(environment, used.server, chosen) ??
        (picked.length === 1 && typeof label === "string" && label.trim() ? label.trim() : `${(typeof label === "string" && label.trim()) || "GenesisFX"} ${environment === "live" ? "live " : ""}${chosen.name}`),
      environment,
      server: used.server,
      email: email.trim(),
      passwordCiphertext: encryptSecret(used.password),
      brokerAccountId: chosen.id,
      brokerAccNum: chosen.accNum,
      currency: chosen.currency,
      enabled: false,
      loginGroup,
      // Demo: risk % sizes each trade; the lot cap only stops a runaway order.
      // Live keeps the conservative 0.1 default until you raise it.
      ...(environment === "demo" ? { maxLotsPerOrder: 100 } : {}),
    } as any);
    await logEvent({ accountId: id, kind: "connect", message: `Connected ${environment} account ${chosen.name} (bot off)${used.note ? `; ${used.note}` : ""}` });
    if (!trade || !accepted) {
      // Marks the demo starter as done so this account stays off until you turn it on.
      await logEvent({ accountId: id, kind: "starter", message: trade && !accepted ? `Bot left off: ${TERMS_REQUIRED}` : "Connected with the bot off, as chosen. Turn it on in its card when you're ready." });
      if (trade && !accepted) notes.push(`${chosen.name}: bot left off. ${TERMS_REQUIRED}`);
    }
    const row = await loadAccount(id);
    if (row) added.push(row);
  }
  forgetClient("", { environment, server: used.server, email: email.trim() });
  // Demo accounts chosen to trade start now; every account gets its strategy lanes graded.
  if (environment === "demo") await ensureDemoStarters().catch((err) => logger.warn(`[autotrade] demo starter failed: ${errMsg(err)}`));
  for (const row of added) if (row.environment === "live") regradeSoon(row);
  // Show real balances on the new cards right away (no trading).
  for (const row of added) void refreshBalance(row).catch(() => undefined);
  res.status(201).json({ account: added[0] ? publicAccount(added[0]) : null, accounts: added.map(publicAccount), note: notes.join("; ") || null });
});

// PATCH /api/admin/autotrade/accounts/:id — risk rules, label, on/off.
// Turning a LIVE account on requires { confirm: "LIVE" }.
router.patch("/accounts/:id", async (req: Request, res: Response) => {
  const acct = await loadAccount(String(req.params.id));
  if (!acct) {
    res.status(404).json({ error: "Account not found" });
    return;
  }
  const b = { ...(req.body ?? {}) };
  // Picking a risk profile sets its sizing (fine-tune afterwards if you like) and its approach.
  let riskProfile = profileOf((acct as { riskProfile?: string }).riskProfile);
  if (b.riskProfile !== undefined) {
    riskProfile = profileOf(b.riskProfile);
    const p = RISK_PROFILES[riskProfile];
    b.riskPerTradePct ??= p.riskPerTradePct;
    b.maxDailyLossPct ??= p.maxDailyLossPct;
    b.maxOpenPositions ??= p.maxOpenPositions;
    if (b.riskPerTradeAmount === undefined) b.riskPerTradeAmount = null;
  }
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
  // Fixed money risk: a positive number, or null/"" to go back to %.
  let riskPerTradeAmount = acct.riskPerTradeAmount;
  if (b.riskPerTradeAmount === null || b.riskPerTradeAmount === "") riskPerTradeAmount = null;
  else if (b.riskPerTradeAmount !== undefined) {
    riskPerTradeAmount = Number(b.riskPerTradeAmount);
    if (!(riskPerTradeAmount > 0 && riskPerTradeAmount <= 1_000_000)) problems.push("Risk per trade amount must be a positive number");
  }
  // Dec 15: no typed "bot balance" or trade credit. Risk follows the broker's real cash balance
  // (credit read from the broker), so these fields are no longer accepted; old clients sending
  // blank values are fine.
  const liveCapital = null as Record<string, unknown> | null;
  const blank = (v: unknown) => v === undefined || v === null || v === "";
  if (!blank(b.liveCapitalUsd)) problems.push("Bot balance is no longer used: the bot risks from the account's real cash balance, read from the broker.");
  if (!blank(b.tradeCreditUsd)) problems.push("Trade credit is now read from the broker only; it can't be typed in.");
  const notificationsEnabled = typeof b.notificationsEnabled === "boolean" ? b.notificationsEnabled : acct.notificationsEnabled;
  const tradeCreditUsd = acct.tradeCreditUsd;
  // Deposits / withdrawals (journal): editable when the automatic figure is off.
  const flows: Record<string, number> = {};
  for (const k of ["depositsUsd", "withdrawalsUsd"] as const) {
    if (b[k] === undefined) continue;
    const v = Number(b[k]);
    if (!(Number.isFinite(v) && v >= 0 && v <= 100_000_000)) problems.push(`${k === "depositsUsd" ? "Deposits" : "Withdrawals"} must be 0 or more`);
    else flows[k] = Math.round(v * 100) / 100;
  }
  // LIVE: which demo account's lanes to copy (null = automatic).
  let laneSourceAccountId = acct.laneSourceAccountId ?? null;
  if (b.laneSourceAccountId !== undefined) {
    if (acct.environment !== "live") problems.push("Only LIVE accounts copy lanes from a demo account");
    else if (b.laneSourceAccountId === null || b.laneSourceAccountId === "") laneSourceAccountId = null;
    else {
      const src = await loadAccount(String(b.laneSourceAccountId));
      if (!src || src.environment !== "demo") problems.push("Pick a DEMO account to copy lanes from");
      else laneSourceAccountId = src.id;
    }
  }
  // Leverage, e.g. 500 for 1:500 (GenesisFX default).
  let leverage = acct.leverage;
  if (b.leverage !== undefined) {
    leverage = Math.round(Number(b.leverage));
    if (!(leverage >= 1 && leverage <= 3000)) problems.push("Leverage must be between 1 and 3000 (e.g. 500 for 1:500)");
  }
  if (problems.length) {
    res.status(400).json({ error: problems.join(". ") });
    return;
  }
  const enabled = typeof b.enabled === "boolean" ? b.enabled : acct.enabled;
  const turningOn = enabled && !acct.enabled;
  if (turningOn && !(await termsAccepted(userIdOf(req)))) {
    res.status(400).json({ error: TERMS_REQUIRED, reason: "terms" });
    return;
  }
  if (turningOn && acct.environment === "live") {
    if (!liveTradingAllowed()) {
      res.status(400).json({ error: "Live trading is switched off on the server. Set AUTOTRADE_ALLOW_LIVE=true in Railway, then try again." });
      return;
    }
    if (b.confirm !== "LIVE") {
      res.status(400).json({ error: "Type LIVE to confirm trading real money on this account." });
      return;
    }
  }
  const label = typeof b.label === "string" && b.label.trim() ? b.label.trim() : acct.label;
  // Turning a LIVE account on: it takes its demo's lanes, strategies and risk first; the demo is switched off.
  let copiedFrom: string | null = null;
  if (turningOn && acct.environment === "live") {
    copiedFrom = (await copyDemoToLive(acct, { turnDemoOff: true }).catch(() => null))?.label ?? null;
  }

  // When copied from demo, the copied risk settings stand (only the on switch and the other fields here apply).
  const riskPatch = copiedFrom ? {} : { ...next, riskPerTradeAmount, riskProfile };
  await db
    .update(autotradeAccountsTable)
    .set({ ...riskPatch, enabled, label, notificationsEnabled, tradeCreditUsd, leverage, laneSourceAccountId, ...flows,
        ...(Object.keys(flows).length
          ? {
              pendingCashFlow: null,
              cashBaselineUsd: acct.lastCashBalance ?? null,
              cashBaselineAt: new Date(),
              flowsAtBaselineUsd: (flows.depositsUsd ?? acct.depositsUsd ?? 0) - (flows.withdrawalsUsd ?? acct.withdrawalsUsd ?? 0),
            }
          : {}), ...(liveCapital ?? {}), updatedAt: new Date() } as any)
    .where(eq(autotradeAccountsTable.id, acct.id));
  if (notificationsEnabled !== acct.notificationsEnabled) {
    forgetMutedAccounts();
    await logEvent({ accountId: acct.id, kind: "settings", message: notificationsEnabled ? "Notifications on" : `Notifications off${acct.environment === "live" ? " (critical LIVE alerts still send)" : ""}` });
  }
  if (tradeCreditUsd !== acct.tradeCreditUsd || leverage !== acct.leverage) {
    await logEvent({
      accountId: acct.id,
      kind: "settings",
      message: `Funds: ${tradeCreditUsd === null ? "trade credit read from the broker" : `trade credit $${tradeCreditUsd.toLocaleString("en-US")} (never risked)`}, leverage 1:${leverage}`,
    });
  }
  if (!copiedFrom && b.riskProfile !== undefined && riskProfile !== profileOf((acct as { riskProfile?: string }).riskProfile)) {
    await logEvent({ accountId: acct.id, kind: "settings", message: `Risk set to ${RISK_PROFILES[riskProfile].label}: ${RISK_PROFILES[riskProfile].summary}` });
  }
  if (enabled !== acct.enabled) {
    await logEvent({
      accountId: acct.id,
      kind: enabled ? "resume" : "halt",
      message: enabled ? `Bot turned on${acct.environment === "live" ? " (LIVE, real money)" : ""}` : "Bot turned off",
    });
  }
  let row = await loadAccount(acct.id);
  if (row && laneSourceAccountId !== (acct.laneSourceAccountId ?? null)) regradeSoon(row);
  // Credit, leverage or bot balance changed: re-read the balance now so the card shows the new figures at once.
  const fundsChanged = tradeCreditUsd !== acct.tradeCreditUsd || leverage !== acct.leverage || liveCapital !== null;
  let balanceNote: string | null = null;
  if (row && fundsChanged && acct.provider !== "tradovate") {
    try {
      await refreshBalance(row);
      row = await loadAccount(acct.id);
      if (row) {
        // The day starts at the new cash equity; a daily-loss halt the change caused is lifted.
        const lift = !!row.haltedReason && /^(Session|Daily) loss limit hit/.test(row.haltedReason);
        await db
          .update(autotradeAccountsTable)
          .set({ dayStartEquity: row.lastEquity, dayStartDate: lossPeriodKey(new Date()), ...(lift ? { haltedReason: null, haltedAt: null } : {}) } as any)
          .where(eq(autotradeAccountsTable.id, acct.id));
        if (lift) await logEvent({ accountId: acct.id, kind: "resume", message: "Halt lifted: the daily-loss halt came from the credit / balance setting, not from trading" });
        row = await loadAccount(acct.id);
      }
    } catch (err) {
      balanceNote = `Saved. Couldn't re-read the balance from TradeLocker just now (${errMsg(err)}); it updates on the next check.`;
    }
  }
  res.json({ account: row && publicAccount(row), note: balanceNote });
});

// POST /api/admin/autotrade/accounts/:id/copy-from-demo — a LIVE account takes
// its demo's lanes, strategies and risk now. { turnDemoOff?: boolean } (default true).
router.post("/accounts/:id/copy-from-demo", async (req: Request, res: Response) => {
  const acct = await loadAccount(String(req.params.id));
  if (!acct || acct.environment !== "live") {
    res.status(400).json({ error: "Pick a LIVE account" });
    return;
  }
  const demo = await copyDemoToLive(acct, { turnDemoOff: req.body?.turnDemoOff !== false });
  if (!demo) {
    res.status(400).json({ error: "No demo account on this broker to copy from. Connect the GenesisFX demo first." });
    return;
  }
  const row = await loadAccount(acct.id);
  res.json({ ok: true, copiedFrom: demo.label, account: row && publicAccount(row) });
});

// POST /api/admin/autotrade/accounts/:id/sync-lanes — Regrade button: the account
// grades its own lanes now, with the latest real results pooled across the bots.
// (Live no longer copies the demo's lanes.)
router.post("/accounts/:id/sync-lanes", async (req: Request, res: Response) => {
  const acct = await loadAccount(String(req.params.id));
  if (!acct) {
    res.status(404).json({ error: "Account not found" });
    return;
  }
  const r = await syncLanesFromDemo(acct);
  const row = await loadAccount(acct.id);
  res.json({ ok: true, changed: r?.changed ?? 0, account: row && publicAccount(row) });
});

// POST /api/admin/autotrade/pause-all — turn the bot off on every account.
// Open positions keep their stops and targets; use Stop & flatten to close them.
router.post("/pause-all", async (_req: Request, res: Response) => {
  const on = await db.select().from(autotradeAccountsTable).where(eq(autotradeAccountsTable.enabled, true));
  if (on.length) {
    await db.update(autotradeAccountsTable).set({ enabled: false, updatedAt: new Date() }).where(eq(autotradeAccountsTable.enabled, true));
    for (const a of on) await logEvent({ accountId: a.id, kind: "halt", message: "Bot turned off (Pause all trading)" });
  }
  res.json({ paused: on.length });
});

// GET /api/admin/autotrade/risk-sim?symbol=XAUUSD&equity=10000&riskPct=1|riskAmount=100
//   &stopPct=0.5|stopAtr=1.5&rr=2&winRate=50
// Works with no account: live price and 1h ATR from free market data, the symbol's standard
// contract size, and the same sizing code the bot uses. Shows the move
// (entry, stop, target prices), money lost/won, and a 20-trade example.
router.get("/risk-sim", async (req: Request, res: Response) => {
  const q = req.query as Record<string, string | undefined>;
  const sym = canonicalSymbol(q.symbol ?? "");
  if (!sym) {
    res.status(400).json({ error: `symbol must be one of ${ALLOWED_SYMBOLS.join(", ")}` });
    return;
  }
  const equity = Number(q.equity ?? 10_000);
  if (!(equity >= 100 && equity <= 100_000_000)) {
    res.status(400).json({ error: "Account size must be at least 100" });
    return;
  }
  const amount = q.riskAmount ? Number(q.riskAmount) : null;
  const riskPct = accountRiskPct(Number(q.riskPct ?? 1) || 1, amount, equity);
  const rr = Math.min(10, Math.max(0.5, Number(q.rr ?? 2) || 2));
  const winRate = Math.min(100, Math.max(0, Number(q.winRate ?? 50)));
  try {
    const now = Date.now();
    const series = await hourlyBars(sym, 30);
    const bars: Bar[] = series.bars.filter((b) => b.t <= now);
    const price = bars.at(-1)?.c;
    const a = atr(bars, 14).at(-1);
    if (!price || !a) throw new Error("No recent prices");
    const stopDistance = q.stopPct ? (price * Math.min(20, Math.max(0.01, Number(q.stopPct)))) / 100 : a * Math.min(10, Math.max(0.2, Number(q.stopAtr ?? 1.5) || 1.5));
    const spec = SYMBOL_SPECS[sym];
    const sim = riskSimulation({
      price,
      atr: a,
      stopDistance,
      equity,
      riskPerTradePct: riskPct,
      rewardRisk: rr,
      winRatePct: winRate,
      contractSize: spec.defaultContractSize,
      // Assumes a USD account. GBPJPY's P&L is in yen, converted at USD/JPY.
      quoteToAccount: spec.quoteCurrency === "JPY" ? await usdPerJpy() : 1,
      minLot: 0.01,
      lotStep: 0.01,
      maxLotsPerOrder: RISK_LIMITS.maxLotsPerOrder,
    });
    res.json({ symbol: sym, label: spec.label, priceSource: series.source, riskPctUsed: riskPct, ...sim });
  } catch (err) {
    res.status(502).json({ error: `Could not price ${sym}: ${errMsg(err)}` });
  }
});


// POST /api/admin/autotrade/accounts/:id/flatten — panic button: turn the
// bot off, halt it, and close every open position on the account.
router.post("/accounts/:id/flatten", async (req: Request, res: Response) => {
  const acct = await loadAccount(String(req.params.id));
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

// POST /api/admin/autotrade/accounts/:id/refresh-balance — read the broker now (no cache), and
// list every account on the same login with its balance, so a transfer that landed in another
// account (or hasn't landed yet) is visible.
router.post("/accounts/:id/refresh-balance", async (req: Request, res: Response) => {
  const acct = await loadAccount(String(req.params.id));
  if (!acct) {
    res.status(404).json({ error: "Account not found" });
    return;
  }
  if (acct.provider === "tradovate") {
    res.status(400).json({ error: "Tradovate balances refresh on every tick." });
    return;
  }
  try {
    const client = clientFor(acct);
    client.forgetAccountCache();
    await refreshBalance(acct);
    const fresh = await loadAccount(acct.id);
    const others = (await client.listAccounts().catch(() => [] as Awaited<ReturnType<typeof client.listAccounts>>))
      .filter((a) => a.accNum !== acct.brokerAccNum || a.id !== acct.brokerAccountId)
      .map((a) => ({ id: a.id, accNum: a.accNum, name: a.name, balance: a.balance, currency: a.currency }));
    res.json({ ok: true, at: new Date().toISOString(), cash: fresh?.lastCashBalance ?? null, equity: fresh?.lastEquity ?? null, credit: fresh?.lastCredit ?? null, others });
  } catch (err) {
    res.status(502).json({ error: `Could not read the broker: ${errMsg(err)}` });
  }
});

// POST /api/admin/autotrade/accounts/:id/balance-is-credit — the owner says how much of the
// broker's Balance is trade credit (GenesisFX shows it inside Balance with no credit field).
// { amount } = that much is credit (default: all of it, a blown account); { clear: true } undoes.
// Cash = Balance − credit everywhere (risk, balances, journal). The cash-flow tracker restarts
// from the new cash, so moving money into "credit" is never read as a withdrawal.
router.post("/accounts/:id/balance-is-credit", async (req: Request, res: Response) => {
  const acct = await loadAccount(String(req.params.id));
  if (!acct) {
    res.status(404).json({ error: "Account not found" });
    return;
  }
  const body = (req.body ?? {}) as { clear?: boolean; amount?: unknown };
  try {
    const state = await clientFor(acct).getAccountState(acct.brokerAccountId, acct.brokerAccNum);
    if (state.balance === null) {
      res.status(502).json({ error: "The broker didn't return a balance." });
      return;
    }
    let credit: number | null = null;
    if (body.clear !== true) {
      const amt = body.amount === undefined || body.amount === null || body.amount === "" ? state.balance : Number(body.amount);
      if (!Number.isFinite(amt) || amt <= 0 || amt > state.balance + 0.005) {
        res.status(400).json({ error: `Credit must be above 0 and at most the balance (${state.balance.toFixed(2)}).` });
        return;
      }
      credit = Math.round(amt * 100) / 100;
    }
    const cash = Math.max(0, Math.round((state.balance - (credit ?? 0)) * 100) / 100);
    const a = acct as typeof acct & { depositsUsd?: number | null; withdrawalsUsd?: number | null };
    const flows = (a.depositsUsd ?? 0) - (a.withdrawalsUsd ?? 0);
    const now = new Date();
    // Money relabelled as credit isn't a trading loss: the drawdown peak and today's start move with it.
    const delta = (credit ?? 0) - (acct.tradeCreditUsd ?? 0);
    const rs = riskStateOf((acct as { riskState?: unknown }).riskState);
    // The session's own start (riskState.session) moves too: each pass recomputes today's start from it.
    const session = rs.session ? { ...rs.session, startEquity: Math.max(0, Math.round((rs.session.startEquity - delta) * 100) / 100) } : rs.session;
    const riskState = { ...rs, ...(rs.peakCash ? { peakCash: Math.max(0, Math.round((rs.peakCash - delta) * 100) / 100) } : {}), session, last: undefined };
    const dayStartEquity = acct.dayStartEquity !== null && acct.dayStartEquity !== undefined ? Math.max(0, acct.dayStartEquity - delta) : acct.dayStartEquity;
    await db
      .update(autotradeAccountsTable)
      .set({ tradeCreditUsd: credit, lastCashBalance: credit === null ? acct.lastCashBalance : cash, lastCredit: credit ?? 0, cashBaselineUsd: cash, cashBaselineAt: now, flowsAtBaselineUsd: flows, pendingCashFlow: null, riskState, dayStartEquity, updatedAt: now } as any)
      .where(eq(autotradeAccountsTable.id, acct.id));
    await refreshBalance({ ...acct, tradeCreditUsd: credit } as typeof acct).catch(() => undefined);
    await logEvent({
      accountId: acct.id,
      kind: "settings",
      message:
        credit === null
          ? "Owner credit cleared: credit read from the broker again"
          : `Owner set trade credit ${credit.toFixed(2)} of the broker balance ${state.balance.toFixed(2)}: cash ${cash.toFixed(2)}${cash <= 0 ? " (account blown, no more trades until a deposit)" : ""}`,
    });
    res.json({ ok: true, tradeCreditUsd: credit, cash });
  } catch (err) {
    res.status(502).json({ error: `Could not read the balance: ${errMsg(err)}` });
  }
});

// GET /api/admin/autotrade/accounts/:id/decisions — the live decision board: each market's
// chart reads (5m / 15m / 1H / 4H) and how far each trading lane got on its latest pass.
router.get("/accounts/:id/decisions", async (req: Request, res: Response) => {
  const acct = await loadAccount(String(req.params.id));
  if (!acct) {
    res.status(404).json({ error: "Account not found" });
    return;
  }
  const lanes = (await db
    .select({ id: autotradeStrategiesTable.id, symbol: autotradeStrategiesTable.symbol, playbook: autotradeStrategiesTable.playbook, timeframe: autotradeStrategiesTable.timeframe, stage: autotradeStrategiesTable.stage, enabled: autotradeStrategiesTable.enabled })
    .from(autotradeStrategiesTable)
    .where(and(eq(autotradeStrategiesTable.accountId, acct.id), eq(autotradeStrategiesTable.enabled, true)))) as Array<{ id: string; symbol: string; playbook: string | null; timeframe: string; stage: string | null; enabled: boolean }>;
  const board = boardFor(acct.id, lanes);
  const session = activeSession(new Date());
  const symbols = [...new Set(lanes.map((l) => l.symbol))].sort().map((symbol) => ({
    symbol,
    reads: board.reads[symbol] ?? {},
    ai: latestChartRead(symbol),
    lanes: lanes
      .filter((l) => l.symbol === symbol)
      .map((l) => ({ id: l.id, name: playbookByKey(l.playbook ?? "")?.name ?? l.playbook ?? "lane", timeframe: l.timeframe, stage: l.stage, decision: board.decisions[l.id] ?? null })),
  }));
  res.json({ at: Date.now(), session, enabled: acct.enabled, halted: acct.haltedReason ?? null, symbols });
});

// POST /api/admin/autotrade/accounts/:id/resume — clear a halt. Does not turn
// the bot on; that's a separate, deliberate toggle.
router.post("/accounts/:id/resume", async (req: Request, res: Response) => {
  const before = await loadAccount(String(req.params.id));
  // Resuming starts a new peak for the auto risk engine, so its drawdown cut starts fresh.
  const rs = riskStateOf((before as { riskState?: unknown } | null)?.riskState);
  // The new peak is today's cash (credit out; the drawdown is measured on cash), and the
  // last plan is dropped so the app doesn't keep showing the old "no new trades" until the next pass.
  const cashNow = before?.lastCashBalance && before.lastCashBalance > 0 ? before.lastCashBalance : before?.lastEquity;
  const riskState = cashNow && cashNow > 0 ? { ...rs, peakCash: cashNow, peakAt: new Date().toISOString(), last: undefined } : { ...rs, last: undefined };
  const result = await db
    .update(autotradeAccountsTable)
    .set({ haltedReason: null, haltedAt: null, updatedAt: new Date(), riskState } as any)
    .where(eq(autotradeAccountsTable.id, String(req.params.id)))
    .returning({ id: autotradeAccountsTable.id });
  if (!result.length) {
    res.status(404).json({ error: "Account not found" });
    return;
  }
  await logEvent({ accountId: String(req.params.id), kind: "resume", message: "Halt cleared by admin" });
  res.json({ ok: true });
});

// DELETE /api/admin/autotrade/accounts/:id — removes the saved login,
// strategies and log. Does not close positions; flatten first if needed.
router.delete("/accounts/:id", async (req: Request, res: Response) => {
  const gone = await loadAccount(String(req.params.id));
  if (gone && gone.provider !== "tradovate") forgetClient(gone.id, gone);
  if (gone && gone.provider === "tradovate") forgetTradovateClient(gone.id);
  invalidateCopy();
  await db.delete(autotradeAccountsTable).where(eq(autotradeAccountsTable.id, String(req.params.id)));
  res.json({ ok: true });
});

// GET /api/admin/autotrade/accounts/:id/risk-preview?riskPct=1&stopAtr=1.5&rr=2&timeframe=15m
// For every allowed symbol: price, spread, ATR, the stop those settings give,
// and the resulting lot size / money at risk, using the live sizing code.
// Symbols with a strategy use that strategy's risk % unless riskPct is passed.
router.get("/accounts/:id/risk-preview", async (req: Request, res: Response) => {
  const acct = await loadAccount(String(req.params.id));
  if (!acct) {
    res.status(404).json({ error: "Account not found" });
    return;
  }
  if (acct.provider === "tradovate") {
    res.status(400).json({ error: "Risk preview covers GenesisFX CFDs. Tradovate sizes whole micro contracts: risk $ ÷ (stop points × $/point), shown on each order." });
    return;
  }
  const q = req.query as Record<string, string | undefined>;
  const riskOverride = q.riskPct !== undefined && q.riskPct !== "" ? Number(q.riskPct) : null;
  if (riskOverride !== null && !(riskOverride > 0 && riskOverride <= RISK_LIMITS.maxRiskPerTradePct)) {
    res.status(400).json({ error: `riskPct must be 0.01–${RISK_LIMITS.maxRiskPerTradePct}` });
    return;
  }
  const stopAtr = Math.min(10, Math.max(0.2, Number(q.stopAtr ?? 1.5) || 1.5));
  const rr = Math.min(10, Math.max(0.5, Number(q.rr ?? 2) || 2));
  const timeframe = (TIMEFRAMES as readonly string[]).includes(q.timeframe ?? "") ? (q.timeframe as string) : "15m";
  const tfMs = timeframeMs(timeframe)!;

  try {
    const client = clientFor(acct);
    const state = await client.getAccountState(acct.brokerAccountId, acct.brokerAccNum);
    // Same money the bot risks: cash only (trade credit out), the live bot balance / demo capital applied.
    const funds = state.equity !== null ? accountFunds({ balance: state.balance, equity: state.equity, raw: state.raw, leverage: acct.leverage, ownerCredit: acct.tradeCreditUsd }) : null;
    const equity = funds ? await accountTradingEquity(acct, funds.cashEquity, openPnlOf(funds, state)) : acct.lastEquity ?? 0;
    const strategies = await db.select().from(autotradeStrategiesTable).where(eq(autotradeStrategiesTable.accountId, acct.id));
    const now = Date.now();

    const rows = await Promise.all(
      ALLOWED_SYMBOLS.map(async (sym) => {
        const strat = strategies.find((s: AutotradeStrategy) => canonicalSymbol(s.symbol) === sym) ?? null;
        const riskPct = riskOverride ?? effectiveRiskPct(acct, strat, equity);
        try {
          const inst = await resolveInstrument(client, acct, sym, strat?.contractSize);
          const [quote, bars] = await Promise.all([
            client.getQuote(acct.brokerAccNum, inst.ins),
            client.getBars(acct.brokerAccNum, inst.ins, timeframe, now - 60 * tfMs * 2, now),
          ]);
          const a = atr(closedBars(bars, tfMs, now), 14).at(-1);
          if (a === undefined || !Number.isFinite(a)) throw new Error("Not enough recent bars for ATR");
          const price = (quote.ask + quote.bid) / 2;
          const spread = Math.max(0, quote.ask - quote.bid);
          const stopDistance = a * stopAtr;
          const preview = riskPreview({
            equity,
            riskPerTradePct: riskPct,
            stopDistance,
            contractSize: inst.contractSize,
            quoteToAccount: inst.quoteToAccount,
            maxLotsPerOrder: acct.maxLotsPerOrder,
            minLot: inst.minLot,
            lotStep: inst.lotStep,
            price,
            spread,
            rewardRisk: rr,
          });
          return {
            symbol: sym,
            label: SYMBOL_SPECS[sym].label,
            available: true,
            brokerName: inst.ins.name,
            riskPct,
            hasStrategy: !!strat,
            price,
            spread,
            atr: a,
            stopDistance,
            contractSize: inst.contractSize,
            contractSizeSource: inst.contractSizeSource,
            quoteCurrency: inst.quoteCurrency,
            ...preview,
          };
        } catch (err) {
          return { symbol: sym, label: SYMBOL_SPECS[sym].label, available: false, ok: false, riskPct, reason: errMsg(err) };
        }
      }),
    );
    res.json({ equity, currency: acct.currency ?? "USD", timeframe, stopAtr, rewardRisk: rr, rows });
  } catch (err) {
    res.status(502).json({ error: `Couldn't build the preview: ${errMsg(err)}` });
  }
});

// ── Strategies ───────────────────────────────────────────────────────────────

/** Allowed ranges for the confluence strategy's settings: [min, max, wholeNumber]. */
const SMC_RANGES: Record<Exclude<keyof SmcParams, "direction">, [number, number, boolean]> = {
  trendPeriod: [0, 400, true],
  atrPeriod: [2, 100, true],
  rsiPeriod: [2, 100, true],
  rsiPullback: [10, 60, false],
  pivotStrength: [1, 10, true],
  fvgLookback: [3, 200, true],
  minFvgAtr: [0, 5, false],
  zoneToleranceAtr: [0.05, 5, false],
  minZoneTouches: [1, 10, true],
  stopBufferAtr: [0, 5, false],
  minRewardRisk: [0.5, 10, false],
  fallbackRewardRisk: [0.5, 10, false],
};

function parseSmcParams(raw: unknown, errs: string[]): Record<string, number> | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== "object") {
    errs.push("params must be an object");
    return undefined;
  }
  const out: Record<string, number> = {};
  // SMA confluence settings live in params for every strategy type.
  const o = raw as Record<string, unknown>;
  if (o.smaFilter !== undefined) out.smaFilter = o.smaFilter === true || o.smaFilter === 1 ? 1 : 0;
  if (o.smaMinScore !== undefined) {
    const n = Number(o.smaMinScore);
    if (!Number.isFinite(n) || n < 0 || n > 1) errs.push("smaMinScore must be 0–1");
    else out.smaMinScore = n;
  }
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const range = SMC_RANGES[k as keyof typeof SMC_RANGES];
    if (!range) continue;
    const n = Number(v);
    const [lo, hi, int] = range;
    if (!Number.isFinite(n) || n < lo || n > hi || (int && !Number.isInteger(n))) {
      errs.push(`${k} must be ${int ? "a whole number " : ""}${lo}–${hi}`);
      continue;
    }
    out[k] = n;
  }
  return out;
}

function parseStrategy(b: any, base?: AutotradeStrategy) {
  const errs: string[] = [];
  const pick = <T,>(k: string, conv: (v: any) => T): T | undefined => (b[k] === undefined ? undefined : conv(b[k]));
  const rawSymbol = pick("symbol", (v) => String(v).trim());
  const symbol = rawSymbol === undefined ? undefined : canonicalSymbol(rawSymbol);
  if (rawSymbol !== undefined && !symbol) errs.push(`Symbol must be one of ${ALLOWED_SYMBOLS.join(", ")}`);
  const riskRaw = b.riskPerTradePct;
  let riskPerTradePct: number | null | undefined;
  if (riskRaw === null || riskRaw === "") riskPerTradePct = null;
  else if (riskRaw !== undefined) {
    riskPerTradePct = Number(riskRaw);
    if (!(riskPerTradePct >= 0.01 && riskPerTradePct <= RISK_LIMITS.maxRiskPerTradePct))
      errs.push(`Risk per trade must be 0.01–${RISK_LIMITS.maxRiskPerTradePct}% (or blank to use the account's)`);
  }
  const s = {
    symbol: symbol ?? undefined,
    type: pick("type", String),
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
    useMarketContext: pick("useMarketContext", Boolean),
    commissionPerLot: pick("commissionPerLot", Number),
    riskPerTradePct,
    params: parseSmcParams(b.params, errs) as unknown,
  };
  const int = (v: any, lo: number, hi: number) => v === undefined || (Number.isInteger(v) && v >= lo && v <= hi);
  const real = (v: any, lo: number, hi: number) => v === undefined || (Number.isFinite(v) && v >= lo && v <= hi);
  if (s.type !== undefined && !(STRATEGY_TYPES as readonly string[]).includes(s.type)) errs.push(`Type must be ${STRATEGY_TYPES.join(" or ")}`);
  if (s.timeframe !== undefined && (!(TIMEFRAMES as readonly string[]).includes(s.timeframe) || !timeframeMs(s.timeframe)))
    errs.push(`Timeframe must be one of ${TIMEFRAMES.join(", ")}`);
  if (!int(s.fastPeriod, 2, 200)) errs.push("Fast EMA must be 2–200");
  if (!int(s.slowPeriod, 3, 400)) errs.push("Slow EMA must be 3–400");
  if (!int(s.trendPeriod, 0, 400)) errs.push("Trend EMA must be 0 (off) or up to 400");
  if (!int(s.atrPeriod, 2, 100)) errs.push("ATR period must be 2–100");
  if (!real(s.stopAtrMultiple, 0.2, 10)) errs.push("Stop ATR multiple must be 0.2–10");
  if (!real(s.rewardRiskRatio, 0.5, 10)) errs.push("Reward:risk must be 0.5–10");
  if (s.direction !== undefined && !["both", "long", "short"].includes(s.direction)) errs.push("Direction must be both, long or short");
  if (!real(s.contractSize, 0.0001, 10_000_000)) errs.push("Contract size must be positive");
  if (!real(s.commissionPerLot, 0, 1000)) errs.push("Commission must be 0–1000 per lot");
  const fast = s.fastPeriod ?? base?.fastPeriod;
  const slow = s.slowPeriod ?? base?.slowPeriod;
  if (fast !== undefined && slow !== undefined && fast >= slow) errs.push("Fast EMA must be shorter than slow EMA");
  const clean: Record<string, unknown> = Object.fromEntries(Object.entries(s).filter(([, v]) => v !== undefined));
  // Merge partial params over the stored ones on edit.
  if (clean.params && base) clean.params = { ...((base.params as object) ?? {}), ...(clean.params as object) };
  return { s: clean, errs };
}

// POST /api/admin/autotrade/strategies — { accountId, symbol, type?, ...settings }. Starts disabled.
// ── Strategy pipeline ────────────────────────────────────────────────────────

// GET /api/admin/autotrade/pipeline — every lane per account with its grade.
router.get("/pipeline", async (_req: Request, res: Response) => {
  const accounts = await db.select().from(autotradeAccountsTable);
  const lanes = await db.select().from(autotradeStrategiesTable).where(eq(autotradeStrategiesTable.managed, true));
  // Real trades: orders the bot placed, and closed trades from the journal.
  const [orders, closed] = await Promise.all([
    db
      .select({ id: autotradeEventsTable.strategyId, n: sql<number>`count(*)::int` })
      .from(autotradeEventsTable)
      .where(eq(autotradeEventsTable.kind, "order_placed"))
      .groupBy(autotradeEventsTable.strategyId),
    db.select().from(autotradeTradesTable),
  ]);
  const taken = new Map(orders.map((o: { id: string | null; n: number }) => [o.id ?? "", o.n]));
  const realFor = (id: string) =>
    realStats(
      closed
        .filter((t: any) => t.strategyId === id)
        .map((t: any) => ({ pnl: t.pnl, r: t.risk && t.exitPrice !== null ? ((t.side === "sell" ? -1 : 1) * (t.exitPrice - t.entryPrice)) / t.risk : null })),
      taken.get(id) ?? 0,
    );
  res.json({
    playbooks: PLAYBOOKS.map((p) => ({ key: p.key, name: p.name, timeframe: p.timeframe, type: p.type, backtestDays: HISTORY_DAYS[p.timeframe] })),
    grading: GRADING,
    settle: SETTLE,
    realRules: REAL_RULES,
    stream: tradeLockerStreamStatus(),
    futuresData: databentoStatus(),
    backupPrices: oandaStatus(),
    session: { active: activeSession(new Date()), offSessionMinWinRate: OFF_SESSION_MIN_WINRATE },
    accounts: accounts.map((a: any) => ({
      id: a.id,
      label: a.label,
      environment: a.environment,
      status: pipelineStatus[a.id] ?? null,
      retired: lanes.filter((l: any) => l.accountId === a.id && l.stage === "retired").length,
      settled: lanes.filter((l: any) => l.accountId === a.id && l.stage !== "retired" && (l.stats as { settled?: boolean } | null)?.settled).length,
      lanes: lanes
        .filter((l: any) => l.accountId === a.id && l.stage !== "retired")
        .map((l: any) => ({
          id: l.id,
          symbol: l.symbol,
          playbook: l.playbook,
          timeframe: l.timeframe,
          stage: l.stage,
          reason: l.stageReason,
          trading: l.enabled,
          riskPct: l.riskPerTradePct,
          stats: l.stats,
          real: realFor(l.id),
          check: (() => {
            const c = laneChecks.get(l.id);
            if (!c) return null;
            const thesis = mtfTheses.get(l.id);
            return { ...c, note: thesis && !c.note.startsWith("setup") ? `${thesis}; ${c.note}` : c.note };
          })(),
          gradedAt: l.gradedAt,
        })),
    })),
  });
});

// POST /api/admin/autotrade/pipeline/:accountId/regrade — grade again now.
router.post("/pipeline/:accountId/regrade", async (req: Request, res: Response) => {
  const acct = await loadAccount(String(req.params.accountId));
  if (!acct) {
    res.status(404).json({ error: "Account not found" });
    return;
  }
  regradeSoon(acct);
  res.json({ ok: true, message: "Grading started; results in a minute or two." });
});

router.post("/strategies", async (_req: Request, res: Response) => {
  // Strategies are built in: the pipeline manages one lane per playbook × symbol.
  res.status(410).json({ error: "Strategies are built into the bot now. See the strategy pipeline for what it trades." });
});

router.post("/strategies/manual", async (req: Request, res: Response) => {
  const b = req.body ?? {};
  const acct = await loadAccount(String(b.accountId ?? ""));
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
  const symbol = s.symbol as CanonSymbol;
  if (s.contractSize === undefined) s.contractSize = SYMBOL_SPECS[symbol].defaultContractSize;
  const id = randomUUID();
  await db.insert(autotradeStrategiesTable).values({ ...(s as any), id, accountId: acct.id, symbol });
  res.status(201).json({ strategy: await loadStrategy(id) });
});

router.patch("/strategies/:id", async (req: Request, res: Response) => {
  const cur = await loadStrategy(String(req.params.id));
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
    .set({
      ...(s as any),
      // Merge params so saving one setting (e.g. the SMA filter) keeps the rest.
      ...(s.params !== undefined ? { params: { ...((cur.params as object | null) ?? {}), ...(s.params as object) } } : {}),
      updatedAt: new Date(),
    })
    .where(eq(autotradeStrategiesTable.id, cur.id));
  res.json({ strategy: await loadStrategy(cur.id) });
});

router.delete("/strategies/:id", async (req: Request, res: Response) => {
  await db.delete(autotradeStrategiesTable).where(eq(autotradeStrategiesTable.id, String(req.params.id)));
  res.json({ ok: true });
});

// ── Backtests ────────────────────────────────────────────────────────────────

// POST /api/admin/autotrade/strategies/:id/backtest — { days?: 7–365, startEquity? }
// Replays the strategy over TradeLocker history with the account's risk
// rules, the live spread, the strategy's commission and — if the strategy
// uses market context — the index and calendar agents as of each bar.
router.post("/strategies/:id/backtest", async (req: Request, res: Response) => {
  const strat = await loadStrategy(String(req.params.id));
  if (!strat) {
    res.status(404).json({ error: "Strategy not found" });
    return;
  }
  const acct = await loadAccount(strat.accountId);
  if (!acct) {
    res.status(404).json({ error: "Account not found" });
    return;
  }
  const tfMs = timeframeMs(strat.timeframe);
  if (!tfMs) {
    res.status(400).json({ error: `Unknown timeframe ${strat.timeframe}` });
    return;
  }
  const days = Math.min(365, Math.max(7, Math.round(Number(req.body?.days) || 90)));
  const startEquity =
    Number(req.body?.startEquity) > 0 ? Number(req.body.startEquity) : acct.lastEquity && acct.lastEquity > 0 ? acct.lastEquity : 10_000;

  try {
    const client = clientFor(acct);
    const inst = await resolveInstrument(client, acct, strat.symbol, strat.contractSize);
    const ev = evaluatorFor(strat);
    const to = Date.now();
    const from = to - days * DAY - ev.warmup * tfMs * 2;
    const [bars, quote] = await Promise.all([
      client.getBarsRange(acct.brokerAccNum, inst.ins, strat.timeframe, tfMs, from, to),
      client.getQuote(acct.brokerAccNum, inst.ins),
    ]);
    const closed = closedBars(bars, tfMs, to);
    if (closed.length < ev.warmup + 50) {
      res.status(400).json({ error: `Only ${closed.length} bars of history came back; need at least ${ev.warmup + 50}.` });
      return;
    }

    let context: BacktestConfig["context"];
    const contextNotes: string[] = [];
    if (strat.useMarketContext) {
      const indexSeries: Partial<Record<CanonSymbol, { bars: Bar[]; scores: number[] }>> = {};
      // Hourly prices for every symbol: indexes and crypto feed the trend agent; all
      // of them feed the relationship monitor.
      const hourly: Partial<Record<CanonSymbol, Bar[]>> = {};
      await Promise.all(
        ALLOWED_SYMBOLS.map(async (sym) => {
          try {
            const ins = await client.findCanonical(acct.brokerAccountId, acct.brokerAccNum, sym);
            if (!ins) return;
            const b = closedBars(await client.getBarsRange(acct.brokerAccNum, ins, "1H", HOUR, from - 600 * HOUR, to), HOUR, to);
            hourly[sym] = b;
            if ((INDEX_SYMBOLS as string[]).includes(sym) || (CRYPTO_SYMBOLS as string[]).includes(sym)) indexSeries[sym] = { bars: b, scores: indexTrendScores(b) };
          } catch (err) {
            contextNotes.push(`${sym}: ${errMsg(err)}`);
          }
        }),
      );
      const events = highImpactEvents(from, to);
      // VIX / dollar / 10-year yield history (Yahoo serves hourly bars for up to ~2 years).
      const spanDays = (to - from) / DAY + 15;
      const range = spanDays <= 58 ? "60d" : spanDays <= 360 ? "1y" : "2y";
      const inter = await fetchIntermarketSeries(range);
      const missing = (["vix", "dollar", "rates"] as const).filter((k) => !inter[k]).map((k) => ({ vix: "VIX", dollar: "dollar index", rates: "10-year yield" })[k]);
      if (missing.length) contextNotes.push(`No history for ${missing.join(", ")}; those rules were skipped.`);
      const relSeries = seriesMapOf(hourly, inter);
      context = (t, side) => {
        const indexScores: Partial<Record<CanonSymbol, number | null>> = {};
        for (const sym of [...INDEX_SYMBOLS, ...CRYPTO_SYMBOLS]) {
          const series = indexSeries[sym];
          indexScores[sym] = series ? scoreAt(series.bars, series.scores, HOUR, t) : null;
        }
        const im = intermarketAt(inter, t);
        const relationships = factorsOf(readRelationships(relSeries, t));
        const hard = intermarketVeto(inst.symbol, side, im, relationships);
        if (hard) return { ok: false, sizeMultiplier: 0, reason: hard };
        const view = symbolView(inst.symbol, { indexScores, macroScore: null, news: null, intermarket: im, relationships, blackout: null });
        return contextVerdict(view, side, blackoutAt(t, events, inst.symbol));
      };
      contextNotes.push(
        "Index, VIX/dollar/yield, relationship-monitor and economic-calendar agents replayed bar by bar (calendar uses official dates where published, estimates before that). The macro ETF read, news sentiment, AI analyst and past earnings dates can't be replayed, so they're left out.",
      );
    }

    // Same 20/50/100 SMA confluence as live, from broker bars per timeframe.
    let smaGateFn: BacktestConfig["sma"];
    const smaCfg = smaSettings(strat.params);
    if (smaCfg.enabled) {
      const series = await Promise.all(
        SMA_TFS.map(async (tf) => {
          const len = SMA_TF_MS[tf];
          const back = (tf === "1D" ? 170 : 115) * len;
          const b = await client.getBarsRange(acct.brokerAccNum, inst.ins, tf, len, from - back, to).catch(() => [] as Bar[]);
          return maSeries(tf, closedBars(b, len, to));
        }),
      );
      smaGateFn = (t, side) => smaGate(maConfluence(series.map((sr) => maStateAt(sr, t))), side, smaCfg.minScore);
    }

    const rules = { ...rulesOf(acct), riskPerTradePct: effectiveRiskPct(acct, strat) };
    const spread = Math.max(0, quote.ask - quote.bid);
    const result = runBacktest({
      bars: closed,
      tfMs,
      evaluate: ev.evaluate,
      warmup: ev.warmup,
      window: ev.window,
      rewardRiskRatio: strat.rewardRiskRatio,
      rules,
      trades247: trades247(inst.symbol),
      startEquity,
      contractSize: inst.contractSize,
      quoteToAccount: inst.quoteToAccount,
      minLot: inst.minLot,
      lotStep: inst.lotStep,
      spread,
      commissionPerLot: strat.commissionPerLot,
      context,
      sma: smaGateFn,
      oosFraction: 0.3,
    });

    const config = {
      days,
      startEquity,
      symbol: inst.symbol,
      brokerName: inst.ins.name,
      type: strat.type,
      timeframe: strat.timeframe,
      params:
        strat.type === "smc_confluence"
          ? strat.params
          : {
              fastPeriod: strat.fastPeriod,
              slowPeriod: strat.slowPeriod,
              trendPeriod: strat.trendPeriod,
              atrPeriod: strat.atrPeriod,
              stopAtrMultiple: strat.stopAtrMultiple,
              rewardRiskRatio: strat.rewardRiskRatio,
            },
      riskPerTradePct: rules.riskPerTradePct,
      spread,
      commissionPerLot: strat.commissionPerLot,
      contractSize: inst.contractSize,
      contractSizeSource: inst.contractSizeSource,
      quoteToAccount: inst.quoteToAccount,
      useMarketContext: strat.useMarketContext,
      contextNotes,
    };
    const id = randomUUID();
    await db.insert(autotradeBacktestsTable).values({ id, strategyId: strat.id, config, result: result as any, pass: result.pass });
    res.json({ backtest: { id, pass: result.pass, createdAt: new Date(), config, result } });
  } catch (err) {
    logger.warn({ err: errMsg(err), strategyId: strat.id }, "[autotrade] backtest failed");
    res.status(502).json({ error: `Backtest failed: ${errMsg(err)}` });
  }
});

// GET /api/admin/autotrade/backtests/:id — full result including trades.
router.get("/backtests/:id", async (req: Request, res: Response) => {
  const [b] = await db.select().from(autotradeBacktestsTable).where(eq(autotradeBacktestsTable.id, String(req.params.id)));
  if (!b) {
    res.status(404).json({ error: "Backtest not found" });
    return;
  }
  res.json({ backtest: b });
});

// ── Market context ───────────────────────────────────────────────────────────

// POST /api/admin/autotrade/context/refresh — run the agents now. Prices come
// from the first connected account, or Yahoo if none is connected.
router.post("/context/refresh", async (_req: Request, res: Response) => {
  const [acct] = (await db.select().from(autotradeAccountsTable).orderBy(autotradeAccountsTable.createdAt)).filter((a: any) => a.provider !== "tradovate");
  try {
    res.json({ context: await refreshContext(acct ? { client: clientFor(acct), acct } : null) });
  } catch (err) {
    res.status(502).json({ error: `Context refresh failed: ${errMsg(err)}` });
  }
});

// ── AI analyst ───────────────────────────────────────────────────────────────

// POST /api/admin/autotrade/analyst/run — { kind: "daily" | "intraday" }. Runs
// the analyst now (broker prices if an account is connected, else Yahoo).
router.post("/analyst/run", async (req: Request, res: Response) => {
  const kind = req.body?.kind === "daily" ? "daily" : "intraday";
  const [acct] = (await db.select().from(autotradeAccountsTable).orderBy(autotradeAccountsTable.createdAt)).filter((a: any) => a.provider !== "tradovate");
  try {
    res.json({ report: await runAnalyst(kind, acct ? { client: clientFor(acct), acct } : null) });
  } catch (err) {
    res.status(502).json({ error: `Analyst run failed: ${errMsg(err)}` });
  }
});

// ── Trades waiting for your approval (LIVE, low win-rate lanes) ─────────────

// GET /api/admin/autotrade/approvals — pending and recent requests (tradeApprovals.ts).
router.get("/approvals", (_req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  res.json({ approvals: listApprovals() });
});

// GET /api/admin/autotrade/approvals/:id/chart — the chart snapshot taken when the bot asked (data URI for the app).
router.get("/approvals/:id/chart", (req: Request, res: Response) => {
  const b64 = approvalChartFor(String(req.params.id));
  if (!b64) return void res.status(404).json({ error: "No chart for that request" });
  res.setHeader("Cache-Control", "private, max-age=3600");
  res.json({ uri: `data:image/png;base64,${b64}` });
});

// POST /api/admin/autotrade/approvals/:id/approve — re-checks the price, then places the order.
router.post("/approvals/:id/approve", async (req: Request, res: Response) => {
  try {
    res.json({ approval: await approveTrade(String(req.params.id)) });
  } catch (err) {
    res.status(400).json({ error: errMsg(err) });
  }
});

// POST /api/admin/autotrade/approvals/:id/skip
router.post("/approvals/:id/skip", (req: Request, res: Response) => {
  try {
    res.json({ approval: skipTrade(String(req.params.id)) });
  } catch (err) {
    res.status(400).json({ error: errMsg(err) });
  }
});

// ── Vision chart agent ───────────────────────────────────────────────────────

// GET /api/admin/autotrade/vision — the agent's status, each market's latest
// daily / 4H read (patterns, checks, bias; picture ids, no pictures) and the
// pattern book with each pattern's measured odds.
router.get("/vision", async (req: Request, res: Response) => {
  try {
    const symbol = typeof req.query.symbol === "string" ? req.query.symbol.toUpperCase() : undefined;
    const reads = (ALLOWED_SYMBOLS as readonly string[]).map((s) => latestChartRead(s)).filter((r): r is NonNullable<typeof r> => !!r);
    res.json({ status: visionStatus(), charts: await latestPictures(symbol), book: patternBookStats(), reads });
  } catch (err) {
    res.status(500).json({ error: errMsg(err) });
  }
});

// GET /api/admin/autotrade/vision/image/:id — one annotated chart as a PNG.
router.get("/vision/image/:id", async (req: Request, res: Response) => {
  const b64 = await pictureById(String(req.params.id)).catch(() => null);
  if (!b64) return void res.status(404).json({ error: "Chart not found" });
  res.setHeader("Content-Type", "image/png");
  res.setHeader("Cache-Control", "private, max-age=86400");
  res.send(Buffer.from(b64, "base64"));
});

// GET /api/admin/autotrade/vision/image/:id/base64 — the same chart as a data URI (the app's Image).
router.get("/vision/image/:id/base64", async (req: Request, res: Response) => {
  const b64 = await pictureById(String(req.params.id)).catch(() => null);
  if (!b64) return void res.status(404).json({ error: "Chart not found" });
  res.json({ uri: `data:image/png;base64,${b64}` });
});

// POST /api/admin/autotrade/vision/read — your screenshot → the AI chart read: long / short / neutral,
// confidence, entry, stop, target and why. { image: "data:image/png;base64,…", symbol?, note? }. With a
// market the bots trade, the levels are checked against its prices and the read counts as its latest.
router.post("/vision/read", async (req: Request, res: Response) => {
  const b = (req.body ?? {}) as { image?: unknown; symbol?: unknown; note?: unknown };
  if (typeof b.image !== "string") return void res.status(400).json({ error: "Send the screenshot as image: a data URL (data:image/png;base64,…)" });
  const img = imageFromDataUrl(b.image);
  if (typeof img === "string") return void res.status(400).json({ error: img });
  try {
    const read = await readScreenshot(img, { symbol: typeof b.symbol === "string" ? b.symbol.toUpperCase() : null, note: typeof b.note === "string" ? b.note : null });
    res.json({ read });
  } catch (err) {
    res.status(502).json({ error: `Chart read failed: ${errMsg(err)}` });
  }
});

// POST /api/admin/autotrade/vision/run — read every market's charts now (a few minutes).
router.post("/vision/run", async (_req: Request, res: Response) => {
  const st = visionStatus();
  if (st.running) return void res.status(409).json({ error: "The vision agent is already reading charts" });
  void runVision({ force: true }).catch((err) => logger.warn(`[vision] manual run: ${errMsg(err)}`));
  res.status(202).json({ started: true });
});

// ── Sector leadership & options ideas ────────────────────────────────────────

// POST /api/admin/autotrade/sectors/scan — run the sector scan now (~30s:
// 31 tickers of daily bars plus a few options chains).
router.post("/sectors/scan", async (_req: Request, res: Response) => {
  try {
    res.json({ scan: await runSectorScan(contextBiasLookup) });
  } catch (err) {
    res.status(502).json({ error: `Sector scan failed: ${errMsg(err)}` });
  }
});

// POST /api/admin/autotrade/sectors/ideas/:id/publish — file an idea as a
// Watching options signal for normal review in the signal studio.
router.post("/sectors/ideas/:id/publish", async (req: Request, res: Response) => {
  try {
    const signalId = await publishIdea(String(req.params.id), req.dbUser?.id ?? null);
    res.json({ signalId });
  } catch (err) {
    res.status(400).json({ error: errMsg(err) });
  }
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

// ── Weekly goal ──────────────────────────────────────────────────────────────
// GET /api/admin/autotrade/live — live prices (in GenesisFX terms), stream
// status and the latest breakouts.
router.get("/live", (_req: Request, res: Response) => {
  res.json({ prices: liveSnapshot(), oanda: oandaStreamStatus(), tradelocker: streamsHub.status(), breakouts: breakouts.slice(0, 15) });
});

// POST /api/admin/autotrade/live/retry-tradelocker — reconnect the TradeLocker stream now.
router.post("/live/retry-tradelocker", (_req: Request, res: Response) => {
  streamsHub.retryNow();
  res.json({ ok: true });
});

// GET /api/admin/autotrade/market-board — sector heatmap, indexes, watchlist groups (2-min cache).
router.get("/market-board", async (_req: Request, res: Response) => {
  try {
    res.json(await marketBoard());
  } catch (err) {
    res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// GET /api/admin/autotrade/capital — every demo / paper bot's own account
// (starting capital, equity now, P&L, trades, setups skipped for size) next to
// the broker's own balance.
router.get("/capital", async (req: Request, res: Response) => {
  // ?view=live: real-money accounts (cash, credit, margin, P&L), kept apart from demo capital.
  if (req.query.view === "live") {
    res.json({ view: "live", ...(await liveBalances()) });
    return;
  }
  const b = await balances();
  const alpacaEquity = alpaca.alpacaConfigured() ? await alpaca.account().then((a) => a.equity).catch(() => null) : null;
  for (const r of b.rows) if (r.bot === "optionslab") r.brokerEquityUsd = alpacaEquity;
  res.json({ ...b, defaultStartUsd: DEFAULT_START_USD });
});

// POST /api/admin/autotrade/capital/reset — { startUsd, confirm: "RESET" }:
// every demo / paper bot starts over from startUsd now. Live is never touched.
router.post("/capital/reset", async (req: Request, res: Response) => {
  if (req.body?.confirm !== "RESET") {
    res.status(400).json({ error: "Confirm the reset: every demo / paper bot starts over from this amount." });
    return;
  }
  try {
    const startUsd = Number(req.body?.startUsd ?? DEFAULT_START_USD);
    // keys: only these bots (e.g. ["account:<id>"]); left out = every demo / paper bot.
    const only = Array.isArray(req.body?.keys) ? (req.body.keys as unknown[]).map(String) : undefined;
    const solUsd = (await currentCryptoContext().catch(() => null))?.solUsd ?? null;
    const keys = await resetCapital(startUsd, solUsd, only);
    res.json({ ok: true, reset: keys.length, keys, startUsd, solUsd });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /api/admin/autotrade/capital/add — { key, amountUsd }: add money to (or, negative,
// take it out of) one demo / paper bot without starting it over. Live is never touched.
router.post("/capital/add", async (req: Request, res: Response) => {
  try {
    const r = await addCapital(String(req.body?.key ?? ""), Number(req.body?.amountUsd));
    res.json({ ok: true, ...r });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// POST /api/admin/autotrade/accounts/:id/auto-risk { on: boolean } — the auto
// risk engine (services/autotrade/autoRisk.ts) on or off for this account. On by default.
// GET /api/admin/autotrade/accounts/:id/cash-flows — deposits and withdrawals, newest first
// (found in the cash balance automatically, or logged by hand).
router.get("/accounts/:id/cash-flows", async (req: Request, res: Response) => {
  const acct = await loadAccount(String(req.params.id));
  if (!acct) {
    res.status(404).json({ error: "Account not found" });
    return;
  }
  res.json({ rows: await cashFlowHistory(acct.id), depositsUsd: acct.depositsUsd ?? null, withdrawalsUsd: acct.withdrawalsUsd ?? null, cashUsd: acct.lastCashBalance ?? null });
});

// POST /api/admin/autotrade/accounts/:id/cash-flows { kind: "deposit" | "withdrawal", amountUsd, note? } —
// log money moved in or out by hand, whatever the bot is doing. Counted once (a flow the cash
// detector already found is confirmed, not added again); on live, the session start and the
// auto-risk peak move with it so it's never counted as profit or loss.
router.post("/accounts/:id/cash-flows", async (req: Request, res: Response) => {
  const acct = await loadAccount(String(req.params.id));
  if (!acct) {
    res.status(404).json({ error: "Account not found" });
    return;
  }
  const kind = req.body?.kind;
  const amount = Number(req.body?.amountUsd);
  if (kind !== "deposit" && kind !== "withdrawal") {
    res.status(400).json({ error: "Pick deposit or withdrawal" });
    return;
  }
  if (!(Number.isFinite(amount) && amount > 0 && amount <= 100_000_000)) {
    res.status(400).json({ error: "Enter an amount above 0" });
    return;
  }
  try {
    let r = await recordCashFlow(acct, { kind, amount, note: typeof req.body?.note === "string" ? req.body.note : null });
    // Read the broker's balance now, so the cash, risk, session start and goals show the move at once
    // (an internal transfer to the wallet is usually already out of the account by the time it's logged).
    if (r.status === "awaiting" && acct.provider !== "tradovate") {
      const fresh = await loadAccount(acct.id);
      if (fresh) await refreshBalance(fresh).catch(() => undefined);
      const still = (await cashFlowHistory(acct.id, 10)).find((x) => x.id === r.id);
      if (still && still.status !== "waiting for the cash") r = { ...r, status: "landed" };
    }
    const note =
      r.status === "matched" ? "Already found in the cash balance: confirmed, not counted twice."
      : r.status === "awaiting" ? "Logged. It isn't in the cash yet: the session start moves when it shows up (the bot waits up to 24 hours)."
      : `Logged.${acct.environment === "live" ? " The session start and risk peak moved with it, so it isn't counted as profit or loss." : ""}`;
    res.json({ ok: true, status: r.status, note, account: await loadAccount(acct.id) });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

// PATCH /api/admin/autotrade/accounts/:id/cash-flows/:flowId { amountUsd } — correct the amount of an
// entry logged by hand (totals, session start and the cash lines follow).
router.patch("/accounts/:id/cash-flows/:flowId", async (req: Request, res: Response) => {
  const acct = await loadAccount(String(req.params.id));
  if (!acct) {
    res.status(404).json({ error: "Account not found" });
    return;
  }
  const amount = Number(req.body?.amountUsd);
  if (!(Number.isFinite(amount) && amount > 0 && amount <= 100_000_000)) {
    res.status(400).json({ error: "Enter an amount above 0" });
    return;
  }
  const r = await editCashFlow(acct, String(req.params.flowId), amount);
  if (!r.ok) {
    res.status(400).json({ error: r.error });
    return;
  }
  res.json({ ok: true });
});

// DELETE /api/admin/autotrade/accounts/:id/cash-flows/:flowId — remove an entry logged by hand (a test).
router.delete("/accounts/:id/cash-flows/:flowId", async (req: Request, res: Response) => {
  const acct = await loadAccount(String(req.params.id));
  if (!acct) {
    res.status(404).json({ error: "Account not found" });
    return;
  }
  const r = await deleteCashFlow(acct, String(req.params.flowId));
  if (!r.ok) {
    res.status(400).json({ error: r.error });
    return;
  }
  res.json({ ok: true });
});

// POST /api/admin/autotrade/transfers { from, to, amountUsd, note? } — an internal transfer, as on
// GenesisFX's Internal Transfer page: "wallet" or an account id on each side, instant, no fee.
// Out of an account = a withdrawal there; into an account = a deposit there. The money itself moves
// in GenesisFX; this records it (each side counted once, the broker's figure stands).
router.post("/transfers", async (req: Request, res: Response) => {
  const from = String(req.body?.from ?? "");
  const to = String(req.body?.to ?? "");
  const amount = Number(req.body?.amountUsd);
  const note = typeof req.body?.note === "string" && req.body.note.trim() ? req.body.note.trim() : null;
  if (!from || !to || from === to) {
    res.status(400).json({ error: "Pick two different accounts" });
    return;
  }
  if (from === "wallet" && to === "wallet") {
    res.status(400).json({ error: "Pick a trading account on one side" });
    return;
  }
  if (!(Number.isFinite(amount) && amount > 0 && amount <= 100_000_000)) {
    res.status(400).json({ error: "Enter an amount above 0" });
    return;
  }
  const src = from === "wallet" ? null : await loadAccount(from);
  const dst = to === "wallet" ? null : await loadAccount(to);
  if ((from !== "wallet" && !src) || (to !== "wallet" && !dst)) {
    res.status(404).json({ error: "Account not found" });
    return;
  }
  // Demo accounts hold play money: nothing moves between them and the real wallet.
  const demo = [src, dst].find((a) => a && (a as AutotradeAccount).environment !== "live");
  if (demo) {
    res.status(400).json({ error: `${demo.label} is a demo account: internal transfers are for live accounts only` });
    return;
  }
  const label = (a: AutotradeAccount | null) => (a ? a.label : "GenesisFX wallet");
  const what = `Internal transfer ${label(src)} → ${label(dst)}${note ? `: ${note}` : ""}`;
  try {
    const out: Array<{ accountId: string; kind: "deposit" | "withdrawal"; status: string }> = [];
    for (const [acct, kind] of [[src, "withdrawal"], [dst, "deposit"]] as const) {
      if (!acct) continue;
      let r = await recordCashFlow(acct, { kind, amount, note: what });
      // Instant at GenesisFX: read the balance now, so it lands straight away.
      if (r.status === "awaiting" && acct.provider !== "tradovate") {
        const fresh = await loadAccount(acct.id);
        if (fresh) await refreshBalance(fresh).catch(() => undefined);
        const still = (await cashFlowHistory(acct.id, 10)).find((x) => x.id === r.id);
        if (still && still.status !== "waiting for the cash") r = { ...r, status: "landed" };
      }
      out.push({ accountId: acct.id, kind, status: r.status });
    }
    const waiting = out.some((o) => o.status === "awaiting");
    res.json({
      ok: true,
      sides: out,
      note: waiting
        ? "Logged. Not in the balance yet: it lands on the next balance read (about a minute), and the session start moves then."
        : "Logged and in the balance. It never counts as profit or loss.",
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.post("/accounts/:id/auto-risk", async (req: Request, res: Response) => {
  const acct = await loadAccount(String(req.params.id));
  if (!acct) {
    res.status(404).json({ error: "Account not found" });
    return;
  }
  const on = req.body?.on !== false;
  const rs = riskStateOf((acct as { riskState?: unknown }).riskState);
  await db.update(autotradeAccountsTable).set({ riskState: { ...rs, auto: on }, updatedAt: new Date() } as any).where(eq(autotradeAccountsTable.id, acct.id));
  await logEvent({ accountId: acct.id, kind: "settings", message: on ? "Auto risk on: settings you changed are used as set; the rest follow the cash. Drawdown, losing-streak and setup-edge protections apply to all" : "Auto risk off: the account's own risk settings apply" });
  res.json({ ok: true, auto: on });
});

// POST /api/admin/autotrade/accounts/:id/small-account { mode: "auto" | "on" | "off", maxLots?: number | null }
// Small account mode (services/autotrade/smallAccount.ts): more trades at the minimum lot (or your
// lot cap), a tighter trail, and a looser bar after a session with no trade. auto = on under $1,000 cash.
router.post("/accounts/:id/small-account", async (req: Request, res: Response) => {
  const acct = await loadAccount(String(req.params.id));
  if (!acct) {
    res.status(404).json({ error: "Account not found" });
    return;
  }
  const mode = req.body?.mode;
  if (mode !== "auto" && mode !== "on" && mode !== "off") {
    res.status(400).json({ error: "mode must be auto, on or off" });
    return;
  }
  const rawLots = req.body?.maxLots;
  const maxLots = rawLots === null || rawLots === undefined || rawLots === "" ? null : Number(rawLots);
  if (maxLots !== null && !(Number.isFinite(maxLots) && maxLots > 0 && maxLots <= 1)) {
    res.status(400).json({ error: "maxLots must be between 0 and 1 lot, or empty for the broker's minimum" });
    return;
  }
  const rs = riskStateOf((acct as { riskState?: unknown }).riskState);
  await db.update(autotradeAccountsTable).set({ riskState: { ...rs, small: { mode, maxLots } }, updatedAt: new Date() } as any).where(eq(autotradeAccountsTable.id, acct.id));
  await logEvent({
    accountId: acct.id,
    kind: "settings",
    message: `Small account mode ${mode === "auto" ? `auto (on under $${SMALL_ACCOUNT.autoBelowCash} cash)` : mode}${maxLots ? `, lot cap ${maxLots}` : ", minimum lot"}. Takes effect now; lanes it adds switch on at the next grading.`,
  });
  res.json({ ok: true, small: { mode, maxLots } });
});

// POST /api/admin/autotrade/accounts/:id/sprint { on: boolean } — Sprint risk level (services/autotrade/sprint.ts):
// 25% a trade at 1:2, 2 trades a day, stepping down as the balance grows and back to normal risk at 5×.
// Demo accounts only for now.
router.post("/accounts/:id/sprint", async (req: Request, res: Response) => {
  const acct = await loadAccount(String(req.params.id));
  if (!acct) {
    res.status(404).json({ error: "Account not found" });
    return;
  }
  if (acct.environment === "live") {
    res.status(400).json({ error: "Sprint runs on demo accounts only until its demo record is reviewed" });
    return;
  }
  const on = req.body?.on === true;
  const rs = riskStateOf((acct as { riskState?: unknown }).riskState);
  const prev = sprintStateOf((rs as { sprint?: unknown }).sprint);
  // The bot's trading equity (the demo balance setting, if set): the sprint's growth is measured from it.
  const cash = acct.lastEquity && acct.lastEquity > 0 ? acct.lastEquity : (acct.lastCashBalance ?? null);
  const sprint = on ? { on: true, startCash: cash ?? undefined, at: new Date().toISOString() } : { ...prev, on: false };
  await db.update(autotradeAccountsTable).set({ riskState: { ...rs, sprint }, updatedAt: new Date() } as any).where(eq(autotradeAccountsTable.id, acct.id));
  await logEvent({
    accountId: acct.id,
    kind: "settings",
    message: on
      ? `Sprint on from ${cash?.toFixed(2) ?? "?"} cash: ${SPRINT_STEPS.filter((s) => !s.graduate).map((s) => `${s.riskPct}% a trade, ${s.tradesPerDay} a day from ${s.from}×`).join("; ")}; back to normal risk at ${SPRINT_STEPS.find((s) => s.graduate)?.from}×. Its setups switch on at the next grading.`
      : "Sprint off: normal risk",
  });
  res.json({ ok: true, sprint });
});

// GET /api/admin/autotrade/session-levels?symbol=XAUUSD&timeframe=5m — the market's latest Asia / London /
// New York sessions: open, high, low, close (services/autotrade/sessionStore.ts).
router.get("/session-levels", async (req: Request, res: Response) => {
  const symbol = typeof req.query.symbol === "string" ? req.query.symbol.toUpperCase().slice(0, 20) : "";
  if (!symbol) {
    res.status(400).json({ error: "symbol is required" });
    return;
  }
  const timeframe = req.query.timeframe === "5m" || req.query.timeframe === "15m" ? req.query.timeframe : undefined;
  res.json({ symbol, sessions: await latestSessionLevels(symbol, timeframe) });
});

// POST /api/admin/autotrade/accounts/:id/hand-lockout { on: boolean, limit?: number }
// Optional hand-trade lockout (services/autotrade/handLimit.ts), off by default: once on, a hand
// position opened past `limit` hand trades in a session is closed at once.
router.post("/accounts/:id/hand-lockout", async (req: Request, res: Response) => {
  const acct = await loadAccount(String(req.params.id));
  if (!acct) {
    res.status(404).json({ error: "Account not found" });
    return;
  }
  const on = req.body?.on === true;
  const limit = Number(req.body?.limit);
  const lim = Number.isFinite(limit) && limit >= 1 && limit <= 100 ? Math.floor(limit) : 10;
  const rs = riskStateOf((acct as { riskState?: unknown }).riskState);
  await db.update(autotradeAccountsTable).set({ riskState: { ...rs, handLockout: { on, limit: lim } }, updatedAt: new Date() } as any).where(eq(autotradeAccountsTable.id, acct.id));
  await logEvent({ accountId: acct.id, kind: "settings", message: on ? `Hand-trade lockout on: after ${lim} hand trades in a session, new hand trades are closed until the next session` : "Hand-trade lockout off" });
  res.json({ ok: true, handLockout: { on, limit: lim } });
});

// GET /api/admin/autotrade/manual-study — the latest study of trades opened by hand:
// setups ranked by how often they're traded (services/autotrade/manualStudy.ts).
router.get("/manual-study", (_req: Request, res: Response) => {
  const s = manualStudy();
  res.json(s ? { at: s.at, days: s.days, accounts: s.accounts, handTrades: s.handTrades, setups: s.setups, lanesWithEvidence: Object.keys(s.evidence).length } : { at: null });
});

// POST /api/admin/autotrade/manual-study/run — run the study now (takes a few minutes).
router.post("/manual-study/run", (_req: Request, res: Response) => {
  void import("../services/autotrade/manualStudy.js").then((m) => m.runManualStudy()).catch(() => undefined);
  res.json({ ok: true, started: true });
});

// GET /api/admin/autotrade/desk — what the bots are telling each other:
// open positions per market across bots, and recent signals / orders / closes.
router.get("/desk", (_req: Request, res: Response) => {
  res.json(deskSnapshot());
});

// GET /api/admin/autotrade/goals — this week's goal per account, with the
// bot's latest pace assessment and any pending request for more risk.
router.get("/goals", async (_req: Request, res: Response) => {
  const accounts = await db.select().from(autotradeAccountsTable).orderBy(autotradeAccountsTable.createdAt);
  const out = [];
  for (const a of accounts) {
    const g = await currentGoal(a.id);
    const base = effectiveRiskPct(a, null, a.lastEquity);
    out.push({
      accountId: a.id,
      label: a.label,
      environment: a.environment,
      enabled: a.enabled,
      equity: a.lastEquity,
      baseRiskPct: base,
      maxMultiplier: maxAllowedMultiplier(base, a.maxDailyLossPct),
      riskProfile: profileOf((a as { riskProfile?: string }).riskProfile),
      goalAutoMax: RISK_PROFILES[profileOf((a as { riskProfile?: string }).riskProfile)].goalAutoMax,
      goal: g
        ? {
            weekStart: g.weekStart,
            window: g.window,
            endsAt: g.endsAt,
            autoMaxMultiplier: g.autoMaxMultiplier,
            targetUsd: g.targetUsd,
            startEquity: g.startEquity,
            riskMultiplier: g.riskMultiplier,
            effectiveMultiplier: effectiveMultiplier(g),
            requestStatus: g.requestStatus,
            request: g.request,
            requestedAt: g.requestedAt,
            decidedAt: g.decidedAt,
            assessment: g.assessment,
            metAt: g.metAt,
          }
        : null,
    });
  }
  res.json({ week: weekStartNY(new Date()), rules: GOAL_RULES, windows: GOAL_WINDOWS, accounts: out });
});

// PUT /api/admin/autotrade/goals/:accountId { targetUsd, window?: week|2weeks|month, autoMax?: 1–2 }
// Sets the target for a time window. autoMax > 1 lets the agents raise size on
// their own (up to that, the risk profile's cap and the rules) to keep pace;
// anything more still needs your approval.
router.put("/goals/:accountId", async (req: Request, res: Response) => {
  const id = String(req.params.accountId);
  const [acct] = await db.select().from(autotradeAccountsTable).where(eq(autotradeAccountsTable.id, id));
  if (!acct) {
    res.status(404).json({ error: "Account not found" });
    return;
  }
  const target = Number(req.body?.targetUsd);
  if (!Number.isFinite(target) || target <= 0) {
    res.status(400).json({ error: "Enter a weekly profit target above $0" });
    return;
  }
  // Your goal, your call: never refused for size. The whole account is cash + trade credit
  // (credit isn't risked, but it is part of what the account is worth); a goal past it gets a heads-up.
  const accountValue = (acct.lastCashBalance ?? acct.lastEquity ?? 0) + (acct.lastCredit ?? 0);
  const note = accountValue > 0 && target > accountValue
    ? `Ambitious: $${target.toLocaleString("en-US")} is more than the whole account ($${accountValue.toFixed(2)} with credit). Risk per trade and the daily loss limit still apply, so it may take longer than this window.`
    : null;
  const now = new Date();
  const week = weekStartNY(now);
  const existing = await currentGoal(id);
  const win: GoalWindow = GOAL_WINDOWS.includes(req.body?.window) ? req.body.window : ((existing?.window as GoalWindow) ?? "week");
  const cap = RISK_PROFILES[profileOf((acct as { riskProfile?: string }).riskProfile)].goalAutoMax;
  const autoMax = req.body?.autoMax === undefined ? (existing?.autoMaxMultiplier ?? 1) : Math.max(1, Math.min(cap, Number(req.body.autoMax) || 1));
  const endsAt = existing && existing.window === win && existing.endsAt ? existing.endsAt : windowEnd(now, win);
  if (existing && existing.weekStart === week) {
    await db.update(autotradeGoalsTable).set({ targetUsd: target, window: win, endsAt, autoMaxMultiplier: autoMax, updatedAt: now }).where(eq(autotradeGoalsTable.id, existing.id));
  } else {
    if (existing) await db.update(autotradeGoalsTable).set({ endsAt: now, updatedAt: now }).where(eq(autotradeGoalsTable.id, existing.id));
    await db
      .insert(autotradeGoalsTable)
      .values({ id: randomUUID(), accountId: id, weekStart: week, targetUsd: target, startEquity: acct.lastEquity ?? null, riskMultiplier: 1, window: win, endsAt, autoMaxMultiplier: autoMax })
      .onConflictDoUpdate({ target: [autotradeGoalsTable.accountId, autotradeGoalsTable.weekStart], set: { targetUsd: target, window: win, endsAt, autoMaxMultiplier: autoMax, updatedAt: now } });
  }
  refreshMultiplier(id, await currentGoal(id));
  const ends = endsAt.toLocaleString("en-US", { timeZone: "America/New_York", weekday: "short", month: "short", day: "numeric", hour: "numeric" });
  await logEvent({
    accountId: id,
    kind: "goal_set",
    message: `Goal set: $${target.toLocaleString("en-US")} by ${ends} ET (${WINDOW_LABEL[win]}). ${autoMax > 1 ? `Agents may size up to ${autoMax}x on their own to keep pace.` : "Agents ask before raising size."}`,
  });
  res.json({ ok: true, note });
});

// POST /api/admin/autotrade/goals/:accountId/decision { approve: boolean }
// Answers the bot's request to trade with more risk. Approval applies the
// requested multiplier for the rest of the week; risk limits still apply.
router.post("/goals/:accountId/decision", async (req: Request, res: Response) => {
  const id = String(req.params.accountId);
  const g = await currentGoal(id);
  if (!g || g.requestStatus !== "pending") {
    res.status(409).json({ error: "There is no pending request for this account" });
    return;
  }
  const approve = req.body?.approve === true;
  const m = Number((g.request as { multiplier?: number } | null)?.multiplier ?? 1);
  const now = new Date();
  await db
    .update(autotradeGoalsTable)
    .set({ requestStatus: approve ? "approved" : "denied", decidedAt: now, riskMultiplier: approve ? m : g.riskMultiplier, updatedAt: now })
    .where(eq(autotradeGoalsTable.id, g.id));
  refreshMultiplier(id, await currentGoal(id));
  await logEvent({
    accountId: id,
    kind: "goal_decision",
    message: approve ? `Approved ${m}x risk for the rest of the week to chase the goal` : "Denied more risk; the bot keeps normal risk this week",
  });
  res.json({ ok: true });
});

// DELETE /api/admin/autotrade/goals/:accountId — drop this week's goal (risk back to normal).
router.delete("/goals/:accountId", async (req: Request, res: Response) => {
  const id = String(req.params.accountId);
  const g = await currentGoal(id);
  if (g) await db.delete(autotradeGoalsTable).where(eq(autotradeGoalsTable.accountId, id));
  refreshMultiplier(id, null);
  res.json({ ok: true });
});

// ── Notifications (the bell) ────────────────────────────────────────────────
// GET /api/admin/autotrade/notifications — what's worth knowing from the last
// 3 days, newest first: orders, closes, suggestions, goal requests, halts,
// errors, pump.fun buys/sells, wallet changes and the analyst's reports.
const NOTIFY_FX: Record<string, { title: string; level: "info" | "warning" | "critical" | "good" }> = {
  order_placed: { title: "Order placed", level: "info" },
  order_failed: { title: "Order failed", level: "warning" },
  position_closed: { title: "Position closed", level: "info" },
  manual_close: { title: "Force-closed", level: "info" },
  suggestion: { title: "Trade suggestion", level: "info" },
  goal_request: { title: "Goal: permission needed", level: "warning" },
  goal_met: { title: "Weekly goal met", level: "good" },
  goal_decision: { title: "Goal decision", level: "info" },
  halt: { title: "Bot halted", level: "critical" },
  flatten: { title: "Positions flattened", level: "warning" },
  error: { title: "Bot error", level: "warning" },
  resume: { title: "Bot resumed", level: "info" },
};
const NOTIFY_CRYPTO: Record<string, { title: string; level: "info" | "warning" | "critical" | "good" }> = {
  buy: { title: "Crypto buy", level: "info" },
  sell: { title: "Crypto sell", level: "info" },
  buy_failed: { title: "Crypto buy failed", level: "warning" },
  sell_failed: { title: "Crypto sell failed", level: "warning" },
  halt: { title: "Crypto bot halted", level: "critical" },
  error: { title: "Crypto bot error", level: "warning" },
  wallet: { title: "Wallet", level: "info" },
};

router.get("/notifications", async (_req: Request, res: Response) => {
  const since = new Date(Date.now() - 3 * 86_400_000);
  const [fx, crypto, reports, accounts, options] = await Promise.all([
    db.select().from(autotradeEventsTable).where(and(gte(autotradeEventsTable.createdAt, since), inArray(autotradeEventsTable.kind, Object.keys(NOTIFY_FX)))).orderBy(desc(autotradeEventsTable.createdAt)).limit(80),
    db.select().from(cryptoEventsTable).where(and(gte(cryptoEventsTable.createdAt, since), inArray(cryptoEventsTable.kind, Object.keys(NOTIFY_CRYPTO)))).orderBy(desc(cryptoEventsTable.createdAt)).limit(60),
    db.select().from(autotradeAnalystReportsTable).where(gte(autotradeAnalystReportsTable.createdAt, since)).orderBy(desc(autotradeAnalystReportsTable.createdAt)).limit(10),
    db.select({ id: autotradeAccountsTable.id, label: autotradeAccountsTable.label, environment: autotradeAccountsTable.environment }).from(autotradeAccountsTable),
    db.select().from(optionProposalsTable).where(gte(optionProposalsTable.createdAt, since)).orderBy(desc(optionProposalsTable.createdAt)).limit(30),
  ]);
  const acctOf = new Map(accounts.map((a: any) => [a.id, a]));
  const items = [
    ...fx.map((e: any) => {
      const meta = NOTIFY_FX[e.kind] ?? { title: e.kind, level: "info" as const };
      const a = acctOf.get(e.accountId) as any;
      return {
        id: `fx:${e.id}`,
        at: new Date(e.createdAt).getTime(),
        source: "futures",
        kind: e.kind,
        level: meta.level,
        title: `${meta.title}${e.symbol ? ` · ${e.symbol}` : ""}${a?.environment === "live" ? " · LIVE" : ""}`,
        body: e.message,
      };
    }),
    ...crypto.map((e: any) => {
      const meta = NOTIFY_CRYPTO[e.kind] ?? { title: e.kind, level: "info" as const };
      return { id: `cr:${e.id}`, at: new Date(e.createdAt).getTime(), source: "crypto", kind: e.kind, level: meta.level, title: `${meta.title}${e.symbol ? ` · ${e.symbol}` : ""}`, body: e.message };
    }),
    ...breakouts.filter((b) => b.at >= since.getTime()).map((b) => ({
      id: `bo:${b.symbol}:${b.at}`,
      at: b.at,
      source: "futures",
      kind: "breakout",
      level: "info" as const,
      title: `${b.symbol} broke ${b.dir === "up" ? "above" : "below"} its 15m range`,
      body: `Live ${Number(b.price.toPrecision(6))} through ${Number(b.level.toPrecision(6))} (${b.source === "oanda" ? "OANDA stream" : b.source === "databento" ? "CME futures" : "GenesisFX"}).`,
    })),
    ...options.map((p: any) => {
      const d = p.data as { contract?: string; quantity?: number; limitPrice?: number; reason?: string; maxLossUsd?: number };
      const verb = p.action === "open" ? "Buy" : "Sell to close";
      return {
        id: `op:${p.id}`,
        at: new Date(p.decidedAt ?? p.createdAt).getTime(),
        source: "options",
        kind: `option_${p.status}`,
        level: p.status === "pending" ? ("warning" as const) : p.status === "failed" ? ("warning" as const) : p.status === "placed" ? ("good" as const) : ("info" as const),
        title: `Options ${p.status === "pending" ? "to approve" : p.status}: ${verb} ${d.quantity ?? ""}× ${d.contract ?? p.symbol}`,
        body: `${d.limitPrice ? `limit $${d.limitPrice}` : ""}${d.maxLossUsd ? `, max loss $${d.maxLossUsd}` : ""}. ${d.reason ?? ""}`.trim(),
      };
    }),
    ...reports.map((r: any) => {
      const d = r.data as { regime?: string; summary?: string; slot?: keyof typeof ANALYST_SLOTS; at?: number };
      return {
        id: `an:${r.id}`,
        at: new Date(r.createdAt).getTime(),
        source: "analyst",
        kind: "analyst",
        level: "info" as const,
        title: `${d.slot ? ANALYST_SLOTS[d.slot].label : "Analyst"}: ${d.regime ?? "report"}`,
        body: String(d.summary ?? "").split(/(?<=[.!?])\s/).slice(0, 2).join(" "),
      };
    }),
  ].sort((a, b) => b.at - a.at).slice(0, 100);
  res.json({ items });
});

export default router;
