// The DEMO ↔ LIVE switch at the top of the admin bots screen.
// Mounted at /api/admin/mode behind requireAuth + requireAdmin.

import { Router, type Request, type Response } from "express";
import { and, eq, inArray } from "drizzle-orm";
import { db, autotradeAccountsTable, autotradeStrategiesTable, autotradeTradesTable, cryptoBotSettingsTable, cryptoPositionsTable, type AutotradeAccount } from "../lib/db.js";
import { requireAuth, requireAdmin } from "../middlewares/requireAuth.js";
import { notifyAdmins } from "../utils/adminAlerts.js";
import { READINESS, cryptoChecks, cryptoRecordRows, futuresChecks, getBotMode, liveReadiness, withTrackRecord, writeBotMode } from "../services/botMode.js";
import { liveTradingAllowed, logEvent } from "../services/autotrade/runner.js";
import { cryptoLiveAllowed, loadCryptoSettings, logCryptoEvent } from "../services/crypto/cryptoRunner.js";
import { labStatus, liveReadiness as optionsReadiness } from "../services/alpaca/lab.js";
import { loadConnection } from "../services/robinhood/connection.js";

const router = Router();
router.use(requireAuth, requireAdmin);

async function status() {
  const [mode, accounts, crypto] = await Promise.all([getBotMode(), db.select().from(autotradeAccountsTable), loadCryptoSettings()]);
  const live = (accounts as AutotradeAccount[]).filter((a) => a.environment === "live");
  const demo = (accounts as AutotradeAccount[]).filter((a) => a.environment === "demo");
  const setup = liveReadiness({
    futuresAllowLive: liveTradingAllowed(),
    liveAccounts: live.length,
    cryptoAllowLive: cryptoLiveAllowed(),
    walletConnected: Boolean(crypto.walletSecretCiphertext),
  });

  // Track record: demo trades (futures) and closed paper positions (crypto).
  const demoIds = demo.map((a) => a.id);
  const [demoTrades, activeLanes, paper] = await Promise.all([
    demoIds.length
      ? db.select({ pnl: autotradeTradesTable.pnl, closedAt: autotradeTradesTable.closedAt }).from(autotradeTradesTable).where(inArray(autotradeTradesTable.accountId, demoIds))
      : Promise.resolve([]),
    demoIds.length
      ? db
          .select({ id: autotradeStrategiesTable.id })
          .from(autotradeStrategiesTable)
          .where(and(inArray(autotradeStrategiesTable.accountId, demoIds), eq(autotradeStrategiesTable.managed, true), eq(autotradeStrategiesTable.stage, "active")))
      : Promise.resolve([]),
    db
      .select({ entrySol: cryptoPositionsTable.entrySol, solOut: cryptoPositionsTable.solOut, closedAt: cryptoPositionsTable.closedAt, strategy: cryptoPositionsTable.strategy })
      .from(cryptoPositionsTable)
      .where(and(eq(cryptoPositionsTable.mode, "paper"), eq(cryptoPositionsTable.status, "closed"))),
  ]);
  const demoPnl = (demoTrades as { pnl: number | null }[]).reduce((a, t) => a + (t.pnl ?? 0), 0);
  const demoEquity = demo.reduce((a, d) => a + (d.lastEquity ?? 0), 0);
  const startEquity = demoEquity > 0 ? demoEquity - demoPnl : 10_000;
  const futures = withTrackRecord(setup.futures, futuresChecks(demoTrades as any, startEquity, (activeLanes as unknown[]).length), "Demo");
  const cryptoSide = withTrackRecord(
    setup.crypto,
    // Only playbooks that can go live count (v5: majors); the old memecoin record is left out.
    cryptoChecks(cryptoRecordRows((paper as any[]).filter((p) => p.closedAt)), crypto.paperStartSol ?? 10),
    "Paper",
  );
  // Options: the paper record (Alpaca) per horizon; the row shows the horizon closest to unlocking (0DTE first on ties).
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
    : { ready: false, reason: "Options lab has no paper record yet (Alpaca keys).", recordReady: false, horizon: "0dte", horizons: [], checks: [] };
  const readiness = { futures, crypto: cryptoSide, options, anyReady: futures.ready || cryptoSide.ready, thresholds: READINESS };
  return {
    mode,
    ...readiness,
    accounts: { live: live.length, demo: demo.length, liveOn: live.filter((a) => a.enabled).length, demoOn: demo.filter((a) => a.enabled).length },
    cryptoOn: crypto.enabled,
  };
}

// GET /api/admin/mode
router.get("/", async (_req: Request, res: Response) => {
  res.json(await status());
});

// POST /api/admin/mode — { mode: "demo" | "live", confirm?: "LIVE" }
// LIVE: live GenesisFX accounts are turned on (if live futures is ready),
// demo accounts stop trading, the crypto bot uses real SOL (if ready).
// DEMO: live accounts are turned off; demo accounts and paper crypto resume.
router.post("/", async (req: Request, res: Response) => {
  const want = req.body?.mode === "live" ? "live" : req.body?.mode === "demo" ? "demo" : null;
  if (!want) {
    res.status(400).json({ error: "mode must be demo or live" });
    return;
  }
  const before = await status();
  if (want === "live") {
    if (req.body?.confirm !== "LIVE") {
      res.status(400).json({ error: "Confirm going live (real money)." });
      return;
    }
    if (!before.anyReady) {
      res.status(400).json({
        error: `Nothing can trade live yet. Futures: ${before.futures.reason}. Crypto: ${before.crypto.reason}.`,
        ...before,
      });
      return;
    }
  }
  await writeBotMode(want);
  const crypto = await loadCryptoSettings();
  await db
    .update(cryptoBotSettingsTable)
    .set({ mode: want === "live" ? "live" : "paper", updatedAt: new Date() })
    .where(eq(cryptoBotSettingsTable.id, crypto.id));

  const accounts = (await db.select().from(autotradeAccountsTable)) as AutotradeAccount[];
  for (const a of accounts.filter((x) => x.environment === "live")) {
    const enabled = want === "live" && before.futures.ready;
    if (a.enabled !== enabled) {
      await db.update(autotradeAccountsTable).set({ enabled, updatedAt: new Date() }).where(eq(autotradeAccountsTable.id, a.id));
      await logEvent({
        accountId: a.id,
        kind: enabled ? "resume" : "halt",
        message: enabled ? "Bot turned on by the LIVE switch (real money)" : "Bot turned off by the DEMO switch",
      });
    }
  }
  await logCryptoEvent("settings", want === "live" ? (before.crypto.ready ? "LIVE switch: real SOL" : `LIVE switch: crypto stays idle (${before.crypto.reason})`) : "DEMO switch: paper trading");

  const after = await status();
  if (want !== before.mode) {
    notifyAdmins({
      level: want === "live" ? "warning" : "info",
      title: want === "live" ? "Bots switched to LIVE" : "Bots switched to DEMO",
      body:
        want === "live"
          ? `Real money. Futures: ${after.futures.ready ? `${after.accounts.liveOn} live account(s) on` : `idle (${after.futures.reason})`}. Crypto: ${after.crypto.ready ? (after.cryptoOn ? "real SOL" : "ready, bot off") : `idle (${after.crypto.reason})`}.`
          : "Demo accounts and paper crypto only. Live accounts are off.",
      dedupeKey: `mode:${want}`,
    });
  }
  res.json(after);
});

export default router;
