// DEMO ↔ LIVE switches, one per bot, and each bot's evaluation thresholds.
// Mounted at /api/admin/mode behind requireAuth + requireAdmin.
//
//   GET  /         every bot: mode, setup, record checks against its thresholds, the thresholds and their allowed ranges
//   POST /         { bot, mode, confirm?: "LIVE" }: switch ONE bot; LIVE only when that bot passes its evaluation
//                  (without `bot`, an older app: DEMO puts every bot in DEMO; LIVE switches each bot that passes)
//   PUT  /rules    { bot, rules: { key: number | null } }: adjust thresholds within their range (null = default)

import { Router, type Request, type Response } from "express";
import { copyDemoToLive } from "../services/autotrade/pipelineRunner.js";
import { logger } from "../lib/logger.js";
import { and, eq, inArray, ne } from "drizzle-orm";
import { db, autotradeAccountsTable, autotradeStrategiesTable, autotradeTradesTable, cryptoBotSettingsTable, cryptoPositionsTable, type AutotradeAccount } from "../lib/db.js";
import { requireAuth, requireAdmin } from "../middlewares/requireAuth.js";
import { notifyAdmins } from "../utils/adminAlerts.js";
import {
  READINESS,
  cryptoChecks,
  cryptoRecordRows,
  futuresChecks,
  getAllModes,
  getBotRules,
  liveReadiness,
  propChecks,
  savedBotRules,
  withTrackRecord,
  writeBotMode,
  writeBotRules,
  type BotId,
  type ReadinessCheck,
  type SideReadiness,
} from "../services/botMode.js";
import { BOTS, BOT_NAMES, applyRulePatch, validateRules, type ResolvedRules } from "../services/liveGates.js";
import { liveTradingAllowed, logEvent } from "../services/autotrade/runner.js";
import { cryptoLiveAllowed, loadCryptoSettings, logCryptoEvent } from "../services/crypto/cryptoRunner.js";
import { clearReadinessCache, labStatus, liveReadiness as optionsReadiness } from "../services/alpaca/lab.js";
import { loadConnection } from "../services/robinhood/connection.js";
import { responseCache } from "../middlewares/responseCache.js";

const router = Router();
router.use(requireAuth, requireAdmin, responseCache());

type BotStatus = SideReadiness & {
  bot: BotId;
  name: string;
  mode: "demo" | "live";
  checks: ReadinessCheck[];
  recordReady: boolean;
  /** What DEMO and LIVE mean for this bot, and what it's doing now. */
  meaning: { demo: string; live: string };
  now: string;
  rules: { values: Record<string, number>; custom: string[]; specs: ResolvedRules["specs"] };
};

const isFunded = (a: AutotradeAccount) => a.propPhase === "funded" || a.propPlan === "direct";

async function status() {
  const [modes, accounts, crypto, rules] = await Promise.all([
    getAllModes(),
    db.select().from(autotradeAccountsTable) as Promise<AutotradeAccount[]>,
    loadCryptoSettings(),
    Promise.all(BOTS.map((b) => getBotRules(b))).then((r) => Object.fromEntries(BOTS.map((b, i) => [b, r[i]!])) as Record<BotId, ResolvedRules>),
  ]);
  const plain = accounts.filter((a: AutotradeAccount) => !a.propFirm);
  const live = plain.filter((a: AutotradeAccount) => a.environment === "live");
  const demo = plain.filter((a: AutotradeAccount) => a.environment === "demo");
  const props = accounts.filter((a: AutotradeAccount) => a.propFirm);
  const evals = props.filter((a: AutotradeAccount) => !isFunded(a));
  const funded = props.filter((a: AutotradeAccount) => isFunded(a));
  const setup = liveReadiness({
    futuresAllowLive: liveTradingAllowed(),
    liveAccounts: live.length,
    cryptoAllowLive: cryptoLiveAllowed(),
    walletConnected: Boolean(crypto.walletSecretCiphertext),
  });

  const demoIds = demo.map((a: AutotradeAccount) => a.id);
  const evalIds = evals.map((a: AutotradeAccount) => a.id);
  const [demoTrades, evalTrades, activeLanes, paper] = await Promise.all([
    demoIds.length ? db.select({ pnl: autotradeTradesTable.pnl, closedAt: autotradeTradesTable.closedAt }).from(autotradeTradesTable).where(and(inArray(autotradeTradesTable.accountId, demoIds), ne(autotradeTradesTable.side, "adjust"))) : Promise.resolve([]),
    evalIds.length ? db.select({ pnl: autotradeTradesTable.pnl, closedAt: autotradeTradesTable.closedAt }).from(autotradeTradesTable).where(and(inArray(autotradeTradesTable.accountId, evalIds), ne(autotradeTradesTable.side, "adjust"))) : Promise.resolve([]),
    demoIds.length
      ? db.select({ id: autotradeStrategiesTable.id }).from(autotradeStrategiesTable).where(and(inArray(autotradeStrategiesTable.accountId, demoIds), eq(autotradeStrategiesTable.managed, true), eq(autotradeStrategiesTable.stage, "active")))
      : Promise.resolve([]),
    db
      .select({ entrySol: cryptoPositionsTable.entrySol, solOut: cryptoPositionsTable.solOut, closedAt: cryptoPositionsTable.closedAt, strategy: cryptoPositionsTable.strategy, meta: cryptoPositionsTable.meta })
      .from(cryptoPositionsTable)
      .where(and(eq(cryptoPositionsTable.mode, "paper"), eq(cryptoPositionsTable.status, "closed"))),
  ]);
  const closedOnly = <T extends { closedAt: Date | null }>(rows: T[]) => rows.filter((t) => t.closedAt) as Array<T & { closedAt: Date }>;
  const startOf = (accts: AutotradeAccount[], trades: Array<{ pnl: number | null }>, fallback: number) => {
    const pnl = trades.reduce((a: number, t) => a + (t.pnl ?? 0), 0);
    const eq = accts.reduce((a: number, d: AutotradeAccount) => a + (d.lastEquity ?? 0), 0);
    return eq > 0 ? eq - pnl : fallback;
  };
  const view = (r: ResolvedRules) => ({ values: r.values, custom: r.custom, specs: r.specs });

  // Futures (GenesisFX and plain Tradovate; Lucid accounts belong to Prop).
  const futures = withTrackRecord(setup.futures, futuresChecks(closedOnly(demoTrades as any), startOf(demo, demoTrades as any, 10_000), (activeLanes as unknown[]).length, Date.now(), rules.futures.values), "Demo");
  // Prop: the record on evaluation accounts unlocks funded accounts.
  const propSetup: SideReadiness = funded.length ? { ready: true, reason: null } : { ready: false, reason: "no funded Lucid account connected (set an account's phase to funded when Lucid upgrades it)" };
  const prop = withTrackRecord(propSetup, propChecks(closedOnly(evalTrades as any), startOf(evals, evalTrades as any, 50_000 * Math.max(1, evals.length)), Date.now(), rules.prop.values), "Evaluation");
  // Crypto: majors paper record.
  const cryptoSide = withTrackRecord(setup.crypto, cryptoChecks(cryptoRecordRows(closedOnly(paper as any[])), crypto.paperStartSol ?? 10, Date.now(), rules.crypto.values), "Paper");
  // Options: the paper record of the horizon closest to unlocking.
  const optReady = await optionsReadiness().catch(() => null);
  const rh = await loadConnection().catch(() => null);
  const lead = optReady ? (["0dte", "day", "swing"] as const).map((h) => optReady[h]).sort((a, b) => Number(b.ready) - Number(a.ready) || b.checks.filter((c) => c.ok).length - a.checks.filter((c) => c.ok).length)[0]! : null;
  const options = lead
    ? {
        ready: lead.ready && Boolean(rh?.tokenCiphertext),
        reason: lead.ready ? (rh?.tokenCiphertext ? null : "Sign in with Robinhood under Connect brokers.") : `Paper record not proven yet (${lead.summary.replace(/^[^:]+: live locked\. Still needed: /, "")})`,
        recordReady: lead.ready,
        horizon: lead.horizon,
        horizons: (["0dte", "day", "swing"] as const).map((h) => ({ horizon: h, ready: optReady![h].ready, met: optReady![h].checks.filter((c) => c.ok).length, of: optReady![h].checks.length, lanes: optReady![h].lanes ?? null })),
        lab: (() => {
          const st = labStatus();
          return { configured: st.configured, keyCheck: st.keyCheck, scansToday: st.scanDay ? st.scansToday : 0, lastScanAt: st.lastEntryScanAt, lastError: st.lastError };
        })(),
        checks: lead.checks.map((c) => ({ key: c.key, label: c.label, value: `${c.have} / ${c.need}`, done: c.ok, progress: c.progress })),
      }
    : { ready: false, reason: "Options lab has no paper record yet (Alpaca keys).", recordReady: false, horizon: "0dte" as const, horizons: [], checks: [] };

  const bots: Record<BotId, BotStatus> = {
    futures: {
      ...futures,
      bot: "futures",
      name: BOT_NAMES.futures,
      mode: modes.futures,
      meaning: { demo: "Trades your GenesisFX/Tradovate DEMO accounts", live: "Trades your LIVE accounts (real money)" },
      now: modes.futures === "live" ? `${live.filter((a: AutotradeAccount) => a.enabled).length} live account(s) on` : `${demo.filter((a: AutotradeAccount) => a.enabled).length} demo account(s) on`,
      rules: view(rules.futures),
    },
    prop: {
      ...prop,
      bot: "prop",
      name: BOT_NAMES.prop,
      mode: modes.prop,
      meaning: { demo: "Trades Lucid EVALUATION accounts only", live: "Also trades FUNDED accounts (real payouts)" },
      now: `${evals.filter((a: AutotradeAccount) => a.enabled).length} evaluation, ${funded.filter((a: AutotradeAccount) => a.enabled).length} funded account(s) on${modes.prop === "demo" && funded.some((a: AutotradeAccount) => a.enabled) ? "; funded accounts wait for LIVE" : ""}`,
      rules: view(rules.prop),
    },
    crypto: {
      ...cryptoSide,
      bot: "crypto",
      name: BOT_NAMES.crypto,
      mode: modes.crypto,
      meaning: { demo: "Paper trades on live prices", live: "Real SOL/USDC from the bot wallet" },
      now: crypto.enabled ? (modes.crypto === "live" ? "trading real money" : "paper trading") : "bot off",
      rules: view(rules.crypto),
    },
    options: {
      ...(options as any),
      bot: "options",
      name: BOT_NAMES.options,
      mode: modes.options,
      meaning: { demo: "Alpaca paper lab only", live: "Robinhood desks trade horizons that passed" },
      now: modes.options === "live" ? (options.ready ? "live orders allowed" : "LIVE, but no horizon has passed yet: paper only") : "paper lab only",
      rules: view(rules.options),
    },
  };
  return {
    bots,
    thresholds: READINESS,
    // Older app builds read these.
    mode: modes.futures,
    futures: bots.futures,
    crypto: bots.crypto,
    options: bots.options,
    anyReady: BOTS.some((b) => bots[b].ready),
    accounts: { live: live.length, demo: demo.length, liveOn: live.filter((a: AutotradeAccount) => a.enabled).length, demoOn: demo.filter((a: AutotradeAccount) => a.enabled).length },
    cryptoOn: crypto.enabled,
  };
}

// GET /api/admin/mode
router.get("/", async (_req: Request, res: Response) => {
  res.json(await status());
});

async function applySwitch(bot: BotId, want: "demo" | "live", ready: boolean) {
  await writeBotMode(bot, want);
  if (bot === "futures") {
    // Live-environment accounts follow the Futures switch (Lucid accounts are Prop's).
    const accounts = (await db.select().from(autotradeAccountsTable)) as AutotradeAccount[];
    for (const a of accounts.filter((x) => x.environment === "live" && !x.propFirm)) {
      const enabled = want === "live" && ready;
      // Going live: this account takes its demo's lanes, strategies and risk; the demo is switched off.
      if (enabled && !a.enabled) await copyDemoToLive(a, { turnDemoOff: true }).catch((err) => logger.warn(`[mode] copy demo to live failed for ${a.label}: ${err instanceof Error ? err.message : String(err)}`));
      if (a.enabled !== enabled) {
        await db.update(autotradeAccountsTable).set({ enabled, updatedAt: new Date() }).where(eq(autotradeAccountsTable.id, a.id));
        await logEvent({ accountId: a.id, kind: enabled ? "resume" : "halt", message: enabled ? "Bot turned on by the Futures LIVE switch (real money)" : "Bot turned off by the Futures DEMO switch" });
      }
    }
  }
  if (bot === "crypto") {
    const c = await loadCryptoSettings();
    await db.update(cryptoBotSettingsTable).set({ mode: want === "live" ? "live" : "paper", updatedAt: new Date() }).where(eq(cryptoBotSettingsTable.id, c.id));
    await logCryptoEvent("settings", want === "live" ? "Crypto switched to LIVE: real money" : "Crypto switched to DEMO: paper trading");
  }
}

// POST /api/admin/mode — { bot, mode, confirm?: "LIVE" }
router.post("/", async (req: Request, res: Response) => {
  const want = req.body?.mode === "live" ? "live" : req.body?.mode === "demo" ? "demo" : null;
  const bot = BOTS.includes(req.body?.bot) ? (req.body.bot as BotId) : null;
  if (!want) {
    res.status(400).json({ error: "mode must be demo or live" });
    return;
  }
  if (req.body?.bot !== undefined && !bot) {
    res.status(400).json({ error: `bot must be one of ${BOTS.join(", ")}` });
    return;
  }
  if (want === "live" && req.body?.confirm !== "LIVE") {
    res.status(400).json({ error: "Confirm going live (real money)." });
    return;
  }
  const before = await status();
  const targets = bot ? [bot] : BOTS;
  if (want === "live") {
    const blocked = targets.filter((b) => !before.bots[b].ready);
    if (bot && blocked.length) {
      res.status(400).json({ error: `${BOT_NAMES[bot]} can't go LIVE yet: ${before.bots[bot].reason}.`, ...before });
      return;
    }
    if (!bot && blocked.length === targets.length) {
      res.status(400).json({ error: `Nothing can trade live yet. ${targets.map((b) => `${BOT_NAMES[b]}: ${before.bots[b].reason}`).join(". ")}.`, ...before });
      return;
    }
  }
  const switched: BotId[] = [];
  for (const b of targets) {
    if (want === "live" && !before.bots[b].ready) continue;
    if (before.bots[b].mode === want) continue;
    await applySwitch(b, want, before.bots[b].ready);
    switched.push(b);
  }
  const after = await status();
  for (const b of switched) {
    notifyAdmins({
      level: want === "live" ? "warning" : "info",
      title: `${BOT_NAMES[b]} switched to ${want === "live" ? "LIVE" : "DEMO"}`,
      body: `${want === "live" ? after.bots[b].meaning.live : after.bots[b].meaning.demo}. Now: ${after.bots[b].now}. The other bots are unchanged.`,
      dedupeKey: `mode:${b}:${want}`,
    });
  }
  res.json(after);
});

// PUT /api/admin/mode/rules — { bot, rules: { key: number | null } }
router.put("/rules", async (req: Request, res: Response) => {
  const bot = BOTS.includes(req.body?.bot) ? (req.body.bot as BotId) : null;
  const patch = req.body?.rules;
  if (!bot || !patch || typeof patch !== "object" || Array.isArray(patch)) {
    res.status(400).json({ error: "Send { bot, rules: { setting: value } }." });
    return;
  }
  const { problems, clean } = validateRules(bot, patch as Record<string, unknown>);
  if (problems.length) {
    res.status(400).json({ error: problems.join("; "), problems });
    return;
  }
  await writeBotRules(bot, applyRulePatch(await savedBotRules(bot), clean));
  if (bot === "options") clearReadinessCache();
  const after = await status();
  const changed = Object.entries(clean).map(([k, v]) => `${after.bots[bot].rules.specs.find((s) => s.key === k)?.label ?? k}: ${v === null ? "default" : v}`);
  notifyAdmins({ level: "info", title: `${BOT_NAMES[bot]} evaluation thresholds changed`, body: `${changed.join(", ")}. They apply the next time ${BOT_NAMES[bot]} is switched to LIVE.`, dedupeKey: `rules:${bot}:${Date.now()}` });
  res.json(after);
});

export default router;
