// Admin-only crypto bot API (docs/adr/0013-crypto-bot.md).
// Mounted at /api/admin/cryptobot behind requireAuth + requireAdmin.

import { Router, type Request, type Response } from "express";
import { and, desc, eq } from "drizzle-orm";
import { db, cryptoBotSettingsTable, cryptoPositionsTable, type CryptoPosition } from "../lib/db.js";
import { requireAuth, requireAdmin } from "../middlewares/requireAuth.js";
import { encryptSecret, hasEncryptionKey } from "../lib/secretBox.js";
import { hasAnthropicKey } from "../lib/anthropic.js";
import { generateKeypair, keypairFromSecret } from "../services/crypto/solana.js";
import { decryptSecret } from "../lib/secretBox.js";
import { getBotMode } from "../services/botMode.js";
import { getSolBalance, rpcUrl } from "../services/crypto/rpc.js";
import { pairsForMints } from "../services/crypto/dexscreener.js";
import { EXITS, MAX_SOL_PER_TRADE, NEW_LAUNCH, TRENDING, positionPnl, validateCryptoSettings } from "../services/crypto/strategy.js";
import {
  cryptoBotServerEnabled,
  cryptoLiveAllowed,
  currentCryptoContext,
  dayStats,
  feedStatus,
  loadCryptoSettings,
  logCryptoEvent,
  paperFreeSol,
  recentCryptoEvents,
  scannerStats,
  sellPosition,
} from "../services/crypto/cryptoRunner.js";

const router = Router();
router.use(requireAuth, requireAdmin);

const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));

function publicSettings(s: Awaited<ReturnType<typeof loadCryptoSettings>>) {
  const { walletSecretCiphertext, ...rest } = s;
  return { ...rest, walletConnected: Boolean(walletSecretCiphertext) };
}

export function positionView(p: CryptoPosition, solUsd: number | null) {
  const open = p.status === "open";
  const m = open ? positionPnl(p, p.lastPriceSol) : { valueSol: 0, pnlSol: p.solOut - p.entrySol, pnlPct: p.entrySol > 0 ? ((p.solOut - p.entrySol) / p.entrySol) * 100 : 0 };
  return {
    id: p.id,
    mode: p.mode,
    strategy: p.strategy,
    mint: p.mint,
    symbol: p.symbol,
    name: p.name,
    venue: p.venue,
    status: p.status,
    entrySol: p.entrySol,
    tokens: p.tokens,
    entryPriceSol: p.entryPriceSol,
    lastPriceSol: p.lastPriceSol,
    highPriceSol: p.highPriceSol,
    solOut: p.solOut,
    tp1Done: p.tp1Done,
    valueSol: m.valueSol,
    pnlSol: m.pnlSol,
    pnlPct: m.pnlPct,
    pnlUsd: solUsd !== null ? m.pnlSol * solUsd : null,
    exitReason: p.exitReason,
    buySignature: p.buySignature,
    openedAt: p.openedAt,
    closedAt: p.closedAt,
    links: {
      pumpfun: `https://pump.fun/coin/${p.mint}`,
      dexscreener: `https://dexscreener.com/solana/${p.mint}`,
      ...(p.buySignature ? { tx: `https://solscan.io/tx/${p.buySignature}` } : {}),
    },
  };
}

// GET /api/admin/cryptobot — everything the crypto card needs.
router.get("/", async (_req: Request, res: Response) => {
  const stored = await loadCryptoSettings();
  const settings = { ...stored, mode: (await getBotMode()) === "live" ? "live" : "paper" };
  const [{ ctx, solUsd }, open, closed, events, stats] = await Promise.all([
    currentCryptoContext().catch(() => ({ ctx: null, solUsd: null })),
    db.select().from(cryptoPositionsTable).where(eq(cryptoPositionsTable.status, "open")).orderBy(desc(cryptoPositionsTable.openedAt)),
    db
      .select()
      .from(cryptoPositionsTable)
      .where(and(eq(cryptoPositionsTable.status, "closed"), eq(cryptoPositionsTable.mode, settings.mode)))
      .orderBy(desc(cryptoPositionsTable.closedAt))
      .limit(30),
    recentCryptoEvents(50),
    dayStats(settings.mode, Date.now()),
  ]);
  let liveBalanceSol: number | null = null;
  if (settings.walletPublicKey) liveBalanceSol = await getSolBalance(settings.walletPublicKey).catch(() => null);
  const allClosed = await db
    .select()
    .from(cryptoPositionsTable)
    .where(and(eq(cryptoPositionsTable.status, "closed"), eq(cryptoPositionsTable.mode, settings.mode)));
  const wins = allClosed.filter((p: CryptoPosition) => p.solOut > p.entrySol).length;
  res.json({
    settings: publicSettings(settings),
    server: {
      enabled: cryptoBotServerEnabled(),
      liveAllowed: cryptoLiveAllowed(),
      encryptionKeySet: hasEncryptionKey(),
      customRpc: Boolean(process.env.SOLANA_RPC_URL),
      rpcHost: new URL(rpcUrl()).host,
      anthropicKeySet: hasAnthropicKey(),
    },
    limits: { maxSolPerTrade: MAX_SOL_PER_TRADE, exits: EXITS, newLaunch: NEW_LAUNCH, trending: TRENDING },
    feed: feedStatus(),
    scanner: scannerStats,
    context: ctx,
    solUsd,
    balances: {
      paperSol: await paperFreeSol(settings),
      liveSol: liveBalanceSol,
    },
    today: { trades: stats.tradesToday, realizedSol: stats.realizedTodaySol, unrealizedSol: stats.unrealizedSol, pnlSol: stats.pnlTodaySol },
    allTime: {
      closedTrades: allClosed.length,
      winRatePct: allClosed.length ? (wins / allClosed.length) * 100 : null,
      realizedSol: allClosed.reduce((s: number, p: CryptoPosition) => s + p.solOut - p.entrySol, 0),
    },
    open: open.map((p: CryptoPosition) => positionView(p, solUsd)),
    closed: closed.map((p: CryptoPosition) => positionView(p, solUsd)),
    events,
  });
});

// PATCH /api/admin/cryptobot/settings
// Switching to live needs { confirm: "LIVE" }, a connected wallet and CRYPTO_ALLOW_LIVE=true.
router.patch("/settings", async (req: Request, res: Response) => {
  const cur = await loadCryptoSettings();
  const b = req.body ?? {};
  const num = (v: unknown, f: number) => (v === undefined ? f : Number(v));
  const next = {
    tradeSizeSol: num(b.tradeSizeSol, cur.tradeSizeSol),
    maxOpenPositions: num(b.maxOpenPositions, cur.maxOpenPositions),
    maxTradesPerDay: num(b.maxTradesPerDay, cur.maxTradesPerDay),
    maxDailyLossSol: num(b.maxDailyLossSol, cur.maxDailyLossSol),
    slippagePct: num(b.slippagePct, cur.slippagePct),
    priorityFeeSol: num(b.priorityFeeSol, cur.priorityFeeSol),
    paperStartSol: num(b.paperStartSol, cur.paperStartSol),
  };
  const problems = validateCryptoSettings(next);
  if (problems.length) {
    res.status(400).json({ error: problems.join(". ") });
    return;
  }
  if (b.mode !== undefined && b.mode !== cur.mode) {
    res.status(400).json({ error: "Paper vs live follows the DEMO/LIVE switch at the top of the screen." });
    return;
  }
  const mode = cur.mode;
  const enabled = typeof b.enabled === "boolean" ? b.enabled : cur.enabled;
  await db
    .update(cryptoBotSettingsTable)
    .set({
      ...next,
      mode,
      enabled,
      newLaunches: typeof b.newLaunches === "boolean" ? b.newLaunches : cur.newLaunches,
      trending: typeof b.trending === "boolean" ? b.trending : cur.trending,
      updatedAt: new Date(),
    })
    .where(eq(cryptoBotSettingsTable.id, cur.id));
  if (enabled !== cur.enabled) await logCryptoEvent(enabled ? "resume" : "halt", enabled ? `Crypto bot turned on (${mode})` : "Crypto bot turned off");
  res.json({ settings: publicSettings(await loadCryptoSettings()) });
});

// POST /api/admin/cryptobot/wallet — { secret }: the bot wallet's secret key
// (base58 or JSON array, as exported from Phantom/Solflare). Validated,
// encrypted, never returned. Use a NEW wallet that holds only bot funds.
router.post("/wallet", async (req: Request, res: Response) => {
  if (!hasEncryptionKey()) {
    res.status(503).json({ error: "The server has no encryption key (CLERK_SECRET_KEY or AUTOTRADE_ENCRYPTION_KEY)." });
    return;
  }
  const secret = typeof req.body?.secret === "string" ? req.body.secret : "";
  let publicKey: string;
  try {
    publicKey = keypairFromSecret(secret).publicKey;
  } catch (err) {
    res.status(400).json({ error: `That isn't a valid Solana secret key: ${errMsg(err)}` });
    return;
  }
  const cur = await loadCryptoSettings();
  await db
    .update(cryptoBotSettingsTable)
    .set({ walletPublicKey: publicKey, walletSecretCiphertext: encryptSecret(secret.trim()), updatedAt: new Date() })
    .where(eq(cryptoBotSettingsTable.id, cur.id));
  await logCryptoEvent("wallet", `Bot wallet connected: ${publicKey}`);
  res.json({ publicKey, balanceSol: await getSolBalance(publicKey).catch(() => null) });
});

// POST /api/admin/cryptobot/wallet/create — one tap: the server makes a new
// wallet just for the bot and keeps its key encrypted. Fund the address it
// returns; back up the key with /wallet/backup.
router.post("/wallet/create", async (_req: Request, res: Response) => {
  if (!hasEncryptionKey()) {
    res.status(503).json({ error: "The server has no encryption key (CLERK_SECRET_KEY or AUTOTRADE_ENCRYPTION_KEY)." });
    return;
  }
  const cur = await loadCryptoSettings();
  if (cur.walletSecretCiphertext) {
    res.status(409).json({ error: "A bot wallet is already connected. Remove it first to make a new one." });
    return;
  }
  const { secret, publicKey } = generateKeypair();
  // Round-trip check before saving: the stored key must reproduce this address.
  if (keypairFromSecret(secret).publicKey !== publicKey) {
    res.status(500).json({ error: "Wallet self-check failed; nothing was saved." });
    return;
  }
  await db
    .update(cryptoBotSettingsTable)
    .set({ walletPublicKey: publicKey, walletSecretCiphertext: encryptSecret(secret), updatedAt: new Date() })
    .where(eq(cryptoBotSettingsTable.id, cur.id));
  await logCryptoEvent("wallet", `New bot wallet created: ${publicKey}`);
  res.json({ publicKey, balanceSol: 0 });
});

// POST /api/admin/cryptobot/wallet/backup — { confirm: "BACKUP" } → the
// wallet's secret key, so it can be imported into Phantom/Solflare. Needed
// if the server's encryption key ever changes, or to withdraw by hand.
router.post("/wallet/backup", async (req: Request, res: Response) => {
  if (req.body?.confirm !== "BACKUP") {
    res.status(400).json({ error: "Confirm to show the backup key." });
    return;
  }
  const cur = await loadCryptoSettings();
  if (!cur.walletSecretCiphertext) {
    res.status(404).json({ error: "No bot wallet connected." });
    return;
  }
  try {
    const secret = decryptSecret(cur.walletSecretCiphertext);
    await logCryptoEvent("wallet", "Backup key was shown in the admin screen");
    res.json({ publicKey: cur.walletPublicKey, secret });
  } catch (err) {
    res.status(500).json({ error: `Couldn't decrypt the stored key: ${errMsg(err)}` });
  }
});

// DELETE /api/admin/cryptobot/wallet — forget the key (not while live positions are open).
router.delete("/wallet", async (req: Request, res: Response) => {
  const cur = await loadCryptoSettings();
  // Never forget a key that still holds funds unless the admin says they've backed it up.
  if (cur.walletPublicKey) {
    const bal = await getSolBalance(cur.walletPublicKey).catch(() => null);
    if ((bal === null || bal > 0.001) && req.body?.confirm !== "BACKED_UP") {
      res.status(400).json({
        error:
          bal === null
            ? "Couldn't check the wallet balance. Show the backup key and save it first, then remove."
            : `This wallet still holds ${bal.toFixed(4)} SOL. Show the backup key and save it first, then remove.`,
        needsBackup: true,
      });
      return;
    }
  }
  const liveOpen = await db
    .select()
    .from(cryptoPositionsTable)
    .where(and(eq(cryptoPositionsTable.status, "open"), eq(cryptoPositionsTable.mode, "live")));
  if (liveOpen.length) {
    res.status(400).json({ error: `Close the ${liveOpen.length} open live position(s) first.` });
    return;
  }
  await db
    .update(cryptoBotSettingsTable)
    .set({ walletPublicKey: null, walletSecretCiphertext: null, mode: "paper", updatedAt: new Date() })
    .where(eq(cryptoBotSettingsTable.id, cur.id));
  await logCryptoEvent("wallet", "Bot wallet removed; back to paper mode");
  res.json({ ok: true });
});

async function closeOne(p: CryptoPosition, reason: string) {
  const settings = await loadCryptoSettings();
  const pair = (await pairsForMints([p.mint])).get(p.mint) ?? null;
  if (pair) p = { ...p, lastPriceSol: pair.priceNative };
  await sellPosition(settings, p, 1, reason, pair);
}

// POST /api/admin/cryptobot/positions/:id/close — sell it all now.
router.post("/positions/:id/close", async (req: Request, res: Response) => {
  const [p] = await db.select().from(cryptoPositionsTable).where(eq(cryptoPositionsTable.id, String(req.params.id)));
  if (!p || p.status !== "open") {
    res.status(404).json({ error: "Open position not found" });
    return;
  }
  try {
    await closeOne(p, "closed by admin");
    res.json({ ok: true });
  } catch (err) {
    res.status(502).json({ error: `Sell failed: ${errMsg(err)}` });
  }
});

// POST /api/admin/cryptobot/close-all — turn the bot off and sell everything.
router.post("/close-all", async (_req: Request, res: Response) => {
  const cur = await loadCryptoSettings();
  await db.update(cryptoBotSettingsTable).set({ enabled: false, updatedAt: new Date() }).where(eq(cryptoBotSettingsTable.id, cur.id));
  const open = await db.select().from(cryptoPositionsTable).where(eq(cryptoPositionsTable.status, "open"));
  const failed: string[] = [];
  for (const p of open as CryptoPosition[]) {
    await closeOne(p, "close all").catch((err) => failed.push(`${p.symbol}: ${errMsg(err)}`));
  }
  await logCryptoEvent("halt", `Close all: bot off, ${open.length - failed.length}/${open.length} positions sold`);
  res.status(failed.length ? 502 : 200).json({ closed: open.length - failed.length, failed });
});

// POST /api/admin/cryptobot/clear-halt
router.post("/clear-halt", async (_req: Request, res: Response) => {
  const cur = await loadCryptoSettings();
  await db.update(cryptoBotSettingsTable).set({ haltedReason: null, updatedAt: new Date() }).where(eq(cryptoBotSettingsTable.id, cur.id));
  await logCryptoEvent("resume", "Halt cleared");
  res.json({ ok: true });
});

// POST /api/admin/cryptobot/paper/reset — wipe paper positions and start over.
router.post("/paper/reset", async (_req: Request, res: Response) => {
  await db.delete(cryptoPositionsTable).where(eq(cryptoPositionsTable.mode, "paper"));
  await logCryptoEvent("settings", "Paper account reset");
  res.json({ ok: true });
});

export default router;
