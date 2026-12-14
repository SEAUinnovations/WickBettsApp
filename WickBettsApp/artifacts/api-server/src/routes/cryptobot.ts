// Admin-only crypto bot API (docs/adr/0013-crypto-bot.md).
// Mounted at /api/admin/cryptobot behind requireAuth + requireAdmin.

import { Router, type Request, type Response } from "express";
import { and, desc, eq } from "drizzle-orm";
import { db, cryptoBotSettingsTable, cryptoPositionsTable, cryptoResearchTable, cryptoTrackedWalletsTable, cryptoWalletSwapsTable, type CryptoPosition } from "../lib/db.js";
import { backfillWallet, currentCopySignals, trackerStatus, walletLabels } from "../services/crypto/walletTracker.js";
import { runDigest, runWalletDiscovery } from "../services/crypto/research.js";
import { base58Decode } from "../services/crypto/solana.js";
import { requireAuth, requireAdmin } from "../middlewares/requireAuth.js";
import { encryptSecret, hasEncryptionKey } from "../lib/secretBox.js";
import { hasAnthropicKey } from "../lib/anthropic.js";
import { generateKeypair, keypairFromSecret, solanaPayUrl, verifySolanaSignature } from "../services/crypto/solana.js";
import { newTotpSecret, otpauthUri, verifyTotp } from "../services/crypto/totp.js";
import { randomBytes } from "node:crypto";
import { decryptSecret } from "../lib/secretBox.js";
import { cryptoPaperOrLive } from "../services/botMode.js";
import { TERMS_REQUIRED, termsAccepted } from "../services/autotrade/terms.js";
import { getSolBalance, rpcUrl } from "../services/crypto/rpc.js";
import { pairsForMints } from "../services/crypto/dexscreener.js";
import { evaluatePlaybooks, playbooksSnapshot, shadowDetail } from "../services/crypto/shadow.js";
import { PLAYBOOK_RULES, REPLAY_COST_PCT } from "../services/crypto/playbooks.js";
import { MAJORS, MAJORS_RULES, PILOT_LIMITS } from "../services/crypto/majors.js";
import { majorsEnabled, majorsStatus, openTestTrade, smokeTest, twinReport } from "../services/crypto/majorsRunner.js";
import { checkCryptoConnection } from "../services/crypto/connectionCheck.js";
import { RUG, TIMING } from "../services/crypto/strategy.js";
import { EXITS, MAX_SOL_PER_TRADE, NEW_LAUNCH, TRENDING, positionPnl, validateCryptoSettings } from "../services/crypto/strategy.js";
import {
  closeMajorPosition,
  cryptoBotServerEnabled,
  cryptoLiveAllowed,
  currentCryptoContext,
  dayStats,
  feedStatus,
  loadCryptoSettings,
  logCryptoEvent,
  paperFreeSol,
  recentCryptoEvents,
  recentLaunchMint,
  recordConnectionTest,
  scannerStats,
  sellPosition,
} from "../services/crypto/cryptoRunner.js";
import { responseCache } from "../middlewares/responseCache.js";

const router = Router();
router.use(requireAuth, requireAdmin, responseCache());

const errMsg = (err: unknown) => (err instanceof Error ? err.message : String(err));

function publicSettings(s: Awaited<ReturnType<typeof loadCryptoSettings>>) {
  const { walletSecretCiphertext, walletPendingCiphertext, mfaSecretCiphertext, mfaPendingCiphertext, ...rest } = s;
  return {
    ...rest,
    walletConnected: Boolean(walletSecretCiphertext),
    walletPending: Boolean(walletPendingCiphertext),
    walletBackedUp: Boolean(s.walletBackedUpAt),
    mfaPending: Boolean(mfaPendingCiphertext),
    fundUrl: s.walletPublicKey && walletSecretCiphertext ? solanaPayUrl(s.walletPublicKey, undefined, s.walletLabel ?? "Wick Betts bot wallet") : null,
  };
}

type Settings = Awaited<ReturnType<typeof loadCryptoSettings>>;

/** When authenticator MFA is on, key actions need a current 6-digit code. Sends the 401 itself. */
function mfaOk(cur: Settings, req: Request, res: Response): boolean {
  if (!cur.mfaEnabled || !cur.mfaSecretCiphertext) return true;
  const code = String(req.body?.mfaCode ?? "");
  let ok = false;
  try {
    ok = verifyTotp(decryptSecret(cur.mfaSecretCiphertext), code);
  } catch {
    ok = false;
  }
  if (!ok) res.status(401).json({ error: code ? "That authenticator code is wrong or expired." : "Enter the 6-digit code from your authenticator app.", needsMfa: true });
  return ok;
}

const label = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 40) : null);
const lastSix = (secret: string) => secret.trim().slice(-6);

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
  const settings = { ...stored, mode: await cryptoPaperOrLive() };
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
    majors: { enabled: majorsEnabled(), rules: MAJORS_RULES, pilotLimits: PILOT_LIMITS, coins: MAJORS.map((m) => m.symbol), ...majorsStatus },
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
  // Majors pilot settings (test plan Phase 4): risk % per trade and most open at once.
  const majorsRiskPct = num(b.majorsRiskPct, cur.majorsRiskPct ?? MAJORS_RULES.riskPct);
  const majorsMaxOpen = num(b.majorsMaxOpen, cur.majorsMaxOpen ?? MAJORS_RULES.maxOpen);
  if (!(majorsRiskPct >= PILOT_LIMITS.riskPct.min && majorsRiskPct <= PILOT_LIMITS.riskPct.max)) problems.push(`Majors risk must be ${PILOT_LIMITS.riskPct.min}–${PILOT_LIMITS.riskPct.max}% per trade`);
  if (!(Number.isInteger(majorsMaxOpen) && majorsMaxOpen >= PILOT_LIMITS.maxOpen.min && majorsMaxOpen <= PILOT_LIMITS.maxOpen.max)) problems.push(`Majors open at once must be ${PILOT_LIMITS.maxOpen.min}–${PILOT_LIMITS.maxOpen.max}`);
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
  if (enabled && !cur.enabled && !(await termsAccepted(String((req as { dbUser?: { id?: unknown } }).dbUser?.id ?? "")))) {
    res.status(400).json({ error: TERMS_REQUIRED, reason: "terms" });
    return;
  }
  await db
    .update(cryptoBotSettingsTable)
    .set({
      ...next,
      majorsRiskPct,
      majorsMaxOpen,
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
  const before = await loadCryptoSettings();
  if (!mfaOk(before, req, res)) return;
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
    .set({
      walletPublicKey: publicKey,
      walletSecretCiphertext: encryptSecret(secret.trim()),
      walletLabel: label(req.body?.label) ?? cur.walletLabel,
      // You imported it, so you already hold the key.
      walletBackedUpAt: new Date(),
      walletPendingPublicKey: null,
      walletPendingCiphertext: null,
      updatedAt: new Date(),
    })
    .where(eq(cryptoBotSettingsTable.id, cur.id));
  await logCryptoEvent("wallet", `Bot wallet imported: ${publicKey}`);
  res.json({ publicKey, balanceSol: await getSolBalance(publicKey).catch(() => null) });
});

// Creating a wallet is two steps so the key can't go live unsaved:
// POST /wallet/create { label, mfaCode? } → a new key, shown ONCE, held as pending.
// POST /wallet/create/confirm { check } → the last 6 characters of that key; then it goes live.
router.post("/wallet/create", async (req: Request, res: Response) => {
  if (!hasEncryptionKey()) {
    res.status(503).json({ error: "The server has no encryption key (CLERK_SECRET_KEY or AUTOTRADE_ENCRYPTION_KEY)." });
    return;
  }
  const cur = await loadCryptoSettings();
  if (cur.walletSecretCiphertext) {
    res.status(409).json({ error: "A bot wallet is already connected. Remove it first to make a new one." });
    return;
  }
  if (!mfaOk(cur, req, res)) return;
  const { secret, publicKey } = generateKeypair();
  if (keypairFromSecret(secret).publicKey !== publicKey) {
    res.status(500).json({ error: "Wallet self-check failed; nothing was saved." });
    return;
  }
  await db
    .update(cryptoBotSettingsTable)
    .set({ walletPendingPublicKey: publicKey, walletPendingCiphertext: encryptSecret(secret), walletLabel: label(req.body?.label) ?? cur.walletLabel, updatedAt: new Date() })
    .where(eq(cryptoBotSettingsTable.id, cur.id));
  await logCryptoEvent("wallet", `New bot wallet generated (waiting for backup check): ${publicKey}`);
  res.json({ publicKey, secret, step: "Save this key somewhere safe (password manager or Phantom → Import private key), then type its last 6 characters to finish." });
});

router.post("/wallet/create/confirm", async (req: Request, res: Response) => {
  const cur = await loadCryptoSettings();
  if (!cur.walletPendingCiphertext || !cur.walletPendingPublicKey) {
    res.status(404).json({ error: "No new wallet waiting. Start again." });
    return;
  }
  const secret = decryptSecret(cur.walletPendingCiphertext);
  if (String(req.body?.check ?? "").trim() !== lastSix(secret)) {
    res.status(400).json({ error: "Those aren't the last 6 characters of the key. Check what you saved." });
    return;
  }
  await db
    .update(cryptoBotSettingsTable)
    .set({
      walletPublicKey: cur.walletPendingPublicKey,
      walletSecretCiphertext: cur.walletPendingCiphertext,
      walletBackedUpAt: new Date(),
      walletPendingPublicKey: null,
      walletPendingCiphertext: null,
      updatedAt: new Date(),
    })
    .where(eq(cryptoBotSettingsTable.id, cur.id));
  await logCryptoEvent("wallet", `Bot wallet${cur.walletLabel ? ` "${cur.walletLabel}"` : ""} is live: ${cur.walletPendingPublicKey}`);
  res.json({ publicKey: cur.walletPendingPublicKey, balanceSol: 0 });
});

router.post("/wallet/create/cancel", async (_req: Request, res: Response) => {
  const cur = await loadCryptoSettings();
  await db
    .update(cryptoBotSettingsTable)
    .set({ walletPendingPublicKey: null, walletPendingCiphertext: null, updatedAt: new Date() })
    .where(eq(cryptoBotSettingsTable.id, cur.id));
  res.json({ ok: true });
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
  if (!mfaOk(cur, req, res)) return;
  try {
    const secret = decryptSecret(cur.walletSecretCiphertext);
    await logCryptoEvent("wallet", "Backup key was shown in the admin screen");
    res.json({ publicKey: cur.walletPublicKey, secret });
  } catch (err) {
    res.status(500).json({ error: `Couldn't decrypt the stored key: ${errMsg(err)}` });
  }
});

// POST /api/admin/cryptobot/wallet/backup/confirm { check } — last 6 characters of the shown key.
router.post("/wallet/backup/confirm", async (req: Request, res: Response) => {
  const cur = await loadCryptoSettings();
  if (!cur.walletSecretCiphertext) {
    res.status(404).json({ error: "No bot wallet connected." });
    return;
  }
  if (String(req.body?.check ?? "").trim() !== lastSix(decryptSecret(cur.walletSecretCiphertext))) {
    res.status(400).json({ error: "Those aren't the last 6 characters of the key." });
    return;
  }
  await db.update(cryptoBotSettingsTable).set({ walletBackedUpAt: new Date(), updatedAt: new Date() }).where(eq(cryptoBotSettingsTable.id, cur.id));
  await logCryptoEvent("wallet", "Key backup confirmed");
  res.json({ ok: true });
});

// PATCH /api/admin/cryptobot/wallet/labels { walletLabel?, paperLabel? }
router.patch("/wallet/labels", async (req: Request, res: Response) => {
  const cur = await loadCryptoSettings();
  const set: Record<string, unknown> = { updatedAt: new Date() };
  if (req.body?.walletLabel !== undefined) set.walletLabel = label(req.body.walletLabel);
  if (req.body?.paperLabel !== undefined) set.paperLabel = label(req.body.paperLabel);
  await db.update(cryptoBotSettingsTable).set(set).where(eq(cryptoBotSettingsTable.id, cur.id));
  res.json({ ok: true });
});

// ── Authenticator MFA ────────────────────────────────────────────────────────

// POST /mfa/setup { mfaCode? } → { secret, uri } to add to an authenticator app.
router.post("/mfa/setup", async (req: Request, res: Response) => {
  const cur = await loadCryptoSettings();
  if (!mfaOk(cur, req, res)) return;
  const secret = newTotpSecret();
  await db.update(cryptoBotSettingsTable).set({ mfaPendingCiphertext: encryptSecret(secret), updatedAt: new Date() }).where(eq(cryptoBotSettingsTable.id, cur.id));
  res.json({ secret, uri: otpauthUri(secret, "Crypto bot wallet") });
});

// POST /mfa/enable { code } — proves the app is set up, then turns MFA on.
router.post("/mfa/enable", async (req: Request, res: Response) => {
  const cur = await loadCryptoSettings();
  if (!cur.mfaPendingCiphertext) {
    res.status(404).json({ error: "Start authenticator setup first." });
    return;
  }
  const secret = decryptSecret(cur.mfaPendingCiphertext);
  if (!verifyTotp(secret, String(req.body?.code ?? ""))) {
    res.status(400).json({ error: "That code doesn't match. Check the app's time and try the newest code." });
    return;
  }
  await db
    .update(cryptoBotSettingsTable)
    .set({ mfaEnabled: true, mfaSecretCiphertext: cur.mfaPendingCiphertext, mfaPendingCiphertext: null, updatedAt: new Date() })
    .where(eq(cryptoBotSettingsTable.id, cur.id));
  await logCryptoEvent("wallet", "Authenticator MFA turned on for wallet actions");
  res.json({ ok: true });
});

// POST /mfa/disable { mfaCode }
router.post("/mfa/disable", async (req: Request, res: Response) => {
  const cur = await loadCryptoSettings();
  if (!cur.mfaEnabled) {
    res.json({ ok: true });
    return;
  }
  if (!mfaOk(cur, req, res)) return;
  await db
    .update(cryptoBotSettingsTable)
    .set({ mfaEnabled: false, mfaSecretCiphertext: null, mfaPendingCiphertext: null, updatedAt: new Date() })
    .where(eq(cryptoBotSettingsTable.id, cur.id));
  await logCryptoEvent("wallet", "Authenticator MFA turned off");
  res.json({ ok: true });
});

// ── Owner wallet (Phantom / MetaMask / Solflare) ─────────────────────────────

const challenges = new Map<string, number>();

// GET /owner/challenge → a one-time message to sign in the wallet extension.
router.get("/owner/challenge", (_req: Request, res: Response) => {
  const now = Date.now();
  for (const [m, at] of challenges) if (now - at > 10 * 60_000) challenges.delete(m);
  const message = `Wick Betts: link this wallet as the owner of the pump.fun bot.\nNonce: ${randomBytes(8).toString("hex")}\nIssued: ${new Date(now).toISOString()}`;
  challenges.set(message, now);
  res.json({ message });
});

// POST /owner { address, signature, message, name? } — proves ownership by signature.
router.post("/owner", async (req: Request, res: Response) => {
  const { address, signature, message } = req.body ?? {};
  if (typeof message !== "string" || !challenges.has(message)) {
    res.status(400).json({ error: "That sign-in request expired. Try connecting again." });
    return;
  }
  challenges.delete(message);
  if (typeof address !== "string" || typeof signature !== "string" || !verifySolanaSignature(address, message, signature)) {
    res.status(400).json({ error: "The wallet signature didn't check out." });
    return;
  }
  const cur = await loadCryptoSettings();
  await db
    .update(cryptoBotSettingsTable)
    .set({ ownerWallet: address, ownerWalletName: label(req.body?.name) ?? "Wallet", ownerWalletVerifiedAt: new Date(), updatedAt: new Date() })
    .where(eq(cryptoBotSettingsTable.id, cur.id));
  await logCryptoEvent("wallet", `Owner wallet linked: ${address}${req.body?.name ? ` (${label(req.body.name)})` : ""}`);
  res.json({ ok: true, address });
});

router.delete("/owner", async (_req: Request, res: Response) => {
  const cur = await loadCryptoSettings();
  await db
    .update(cryptoBotSettingsTable)
    .set({ ownerWallet: null, ownerWalletName: null, ownerWalletVerifiedAt: null, updatedAt: new Date() })
    .where(eq(cryptoBotSettingsTable.id, cur.id));
  res.json({ ok: true });
});

// DELETE /api/admin/cryptobot/wallet — forget the key (not while live positions are open).
router.delete("/wallet", async (req: Request, res: Response) => {
  const cur = await loadCryptoSettings();
  if (!mfaOk(cur, req, res)) return;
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

export async function closeOne(p: CryptoPosition, reason: string) {
  if (p.strategy === "majors") return closeMajorPosition(p, reason);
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

// POST /api/admin/cryptobot/majors/test-trade { coin, stopPct? } — paper only; never counts in the record.
router.post("/majors/test-trade", async (req: Request, res: Response) => {
  try {
    const settings = { ...(await loadCryptoSettings()), mode: await cryptoPaperOrLive() };
    const raw = req.body?.stopPct;
    const stopPct = raw === undefined || raw === null || raw === "" ? null : Number(raw);
    const pos = await openTestTrade(settings, String(req.body?.coin ?? ""), stopPct, logCryptoEvent);
    res.json({ ok: true, position: { id: pos.id, symbol: pos.symbol, entryUsd: pos.entryPriceSol, stopUsd: (pos.meta as { stop?: number }).stop ?? null } });
  } catch (err) {
    res.status(400).json({ error: errMsg(err) });
  }
});

// POST /api/admin/cryptobot/smoke-test { usd, confirm: "SMOKE", mfaCode? } — REAL money: USDC → SOL → USDC.
let smokeRunning = false;
router.post("/smoke-test", async (req: Request, res: Response) => {
  if (req.body?.confirm !== "SMOKE") {
    res.status(400).json({ error: "Type SMOKE to confirm: this swaps real USDC to SOL and back." });
    return;
  }
  if (!cryptoLiveAllowed()) {
    res.status(400).json({ error: "Real-money trading is off on the server: set CRYPTO_ALLOW_LIVE=true in Railway for the test, and unset it after if you like." });
    return;
  }
  const cur = await loadCryptoSettings();
  if (!cur.walletSecretCiphertext) {
    res.status(400).json({ error: "Create the bot wallet first." });
    return;
  }
  if (!mfaOk(cur, req, res)) return;
  if (smokeRunning) {
    res.status(409).json({ error: "A smoke test is already running." });
    return;
  }
  smokeRunning = true;
  try {
    res.json(await smokeTest(cur, Number(req.body?.usd ?? 5), logCryptoEvent));
  } catch (err) {
    res.status(400).json({ error: errMsg(err) });
  } finally {
    smokeRunning = false;
  }
});

// GET /api/admin/cryptobot/majors/twins — live trades next to their paper twins.
router.get("/majors/twins", async (_req: Request, res: Response) => {
  res.json(await twinReport());
});

// POST /api/admin/cryptobot/connection/test — checks pump.fun (PumpPortal stream + trade
// building), the Solana RPC, the wallet, Jupiter and Coinbase. Signs and spends nothing.
let lastConnTestAt = 0;
router.post("/connection/test", async (_req: Request, res: Response) => {
  // PumpPortal drops clients that open many sockets: one test every 20 s at most.
  if (Date.now() - lastConnTestAt < 20_000) {
    res.status(429).json({ error: "A connection test just ran; try again in a few seconds." });
    return;
  }
  lastConnTestAt = Date.now();
  try {
    const settings = await loadCryptoSettings();
    const mode = await cryptoPaperOrLive();
    const result = await checkCryptoConnection({ settings, feed: feedStatus(), sampleMint: recentLaunchMint(), mode });
    recordConnectionTest(result.ok);
    await logCryptoEvent("settings", `Connection test: ${result.ok ? "all required checks passed" : "problems found"} (${result.checks.map((c) => `${c.key} ${c.ok ? "ok" : c.optional ? "optional" : "FAIL"}`).join(", ")})`);
    res.json({ ...result, at: new Date().toISOString() });
  } catch (err) {
    res.status(500).json({ error: errMsg(err) });
  }
});

// POST /api/admin/cryptobot/clear-halt
router.post("/clear-halt", async (_req: Request, res: Response) => {
  const cur = await loadCryptoSettings();
  await db.update(cryptoBotSettingsTable).set({ haltedReason: null, updatedAt: new Date() }).where(eq(cryptoBotSettingsTable.id, cur.id));
  await logCryptoEvent("resume", "Halt cleared");
  res.json({ ok: true });
});

// POST /api/admin/cryptobot/paper/topup { amountSol } — add fake SOL to the paper wallet.
router.post("/paper/topup", async (req: Request, res: Response) => {
  const amount = Number(req.body?.amountSol);
  if (!Number.isFinite(amount) || amount <= 0 || amount > 1000) {
    res.status(400).json({ error: "Top up between 0 and 1000 paper SOL." });
    return;
  }
  const cur = await loadCryptoSettings();
  const paperStartSol = Number((cur.paperStartSol + amount).toFixed(4));
  await db.update(cryptoBotSettingsTable).set({ paperStartSol, updatedAt: new Date() }).where(eq(cryptoBotSettingsTable.id, cur.id));
  await logCryptoEvent("settings", `Added ${amount} paper SOL${cur.paperLabel ? ` to "${cur.paperLabel}"` : ""}`);
  res.json({ ok: true, paperStartSol });
});

// ── Smart money (copy-trading research) ─────────────────────────────────────

// GET /smart-money — tracked wallets with their measured record, recent swaps, live copy signals.
router.get("/smart-money", async (_req: Request, res: Response) => {
  const [wallets, swaps, signals] = await Promise.all([
    db.select().from(cryptoTrackedWalletsTable).orderBy(desc(cryptoTrackedWalletsTable.addedAt)),
    db.select().from(cryptoWalletSwapsTable).orderBy(desc(cryptoWalletSwapsTable.at)).limit(40),
    currentCopySignals(new Map()).catch(() => []),
  ]);
  const labels = await walletLabels([...new Set(swaps.map((x: any) => x.wallet))]);
  res.json({
    status: trackerStatus,
    wallets,
    swaps: swaps.map((x: any) => ({ ...x, label: labels.get(x.wallet) ?? x.wallet.slice(0, 6) })),
    signals,
    rules: "A wallet is VERIFIED only by the round trips we watched it make: positive average return with t-statistic > 1.645 over 8+ round trips. Only verified wallets (or two watched wallets agreeing) can trigger a copy, never if the price already ran 30% past their entry.",
  });
});

// POST /smart-money/discover — ask the analyst to find wallets now (it also runs daily).
router.post("/smart-money/discover", async (_req: Request, res: Response) => {
  if (!hasAnthropicKey()) {
    res.status(400).json({ error: "Add ANTHROPIC_API_KEY in Railway to let the analyst search for wallets." });
    return;
  }
  const r = await runWalletDiscovery((kind, message) => logCryptoEvent(kind, message));
  if (!r) {
    res.status(409).json({ error: "The analyst is already searching, or the search failed; check the log." });
    return;
  }
  res.json(r);
});

// POST /smart-money/wallets { address, label?, source? }
router.post("/smart-money/wallets", async (req: Request, res: Response) => {
  const address = String(req.body?.address ?? "").trim();
  let ok = false;
  try {
    ok = base58Decode(address).length === 32;
  } catch {
    ok = false;
  }
  if (!ok) {
    res.status(400).json({ error: "That isn't a Solana wallet address." });
    return;
  }
  const count = (await db.select({ a: cryptoTrackedWalletsTable.address }).from(cryptoTrackedWalletsTable)).length;
  if (count >= 30) {
    res.status(400).json({ error: "Tracking 30 wallets already; remove one first." });
    return;
  }
  await db
    .insert(cryptoTrackedWalletsTable)
    .values({ address, label: label(req.body?.label), source: label(req.body?.source) ?? "added by admin", enabled: true })
    .onConflictDoNothing();
  await logCryptoEvent("wallet", `Now tracking ${label(req.body?.label) ?? address} (unverified until its own trades prove it)`);
  // Backfill its recent history in the background so it can be scored sooner.
  void backfillWallet(address).catch(() => undefined);
  res.status(201).json({ ok: true });
});

router.patch("/smart-money/wallets/:address", async (req: Request, res: Response) => {
  const set: Record<string, unknown> = {};
  if (typeof req.body?.enabled === "boolean") set.enabled = req.body.enabled;
  if (req.body?.label !== undefined) set.label = label(req.body.label);
  if (Object.keys(set).length) await db.update(cryptoTrackedWalletsTable).set(set).where(eq(cryptoTrackedWalletsTable.address, String(req.params.address)));
  res.json({ ok: true });
});

router.delete("/smart-money/wallets/:address", async (req: Request, res: Response) => {
  await db.delete(cryptoTrackedWalletsTable).where(eq(cryptoTrackedWalletsTable.address, String(req.params.address)));
  res.json({ ok: true });
});

// ── Research analyst ─────────────────────────────────────────────────────────

// GET /research — latest edge digest and recent token fact-checks.
// GET /api/admin/cryptobot/playbooks — each playbook's stage (study → test →
// active), its shadow and paper record, and recent shadow trades (evidence).
router.get("/playbooks", async (_req: Request, res: Response) => {
  res.json({ ...(await playbooksSnapshot()), rules: PLAYBOOK_RULES, costPct: REPLAY_COST_PCT, timing: TIMING, rug: RUG });
});

// POST /api/admin/cryptobot/playbooks/evaluate — re-score the playbooks now.
router.post("/playbooks/evaluate", async (_req: Request, res: Response) => {
  await evaluatePlaybooks();
  res.json(await playbooksSnapshot());
});

// GET /api/admin/cryptobot/shadow/:id — one shadow trade with its recorded price path.
router.get("/shadow/:id", async (req: Request, res: Response) => {
  const r = await shadowDetail(String(req.params.id));
  if (!r) {
    res.status(404).json({ error: "No such shadow trade" });
    return;
  }
  res.json(r);
});

router.get("/research", async (_req: Request, res: Response) => {
  const [digest] = await db.select().from(cryptoResearchTable).where(eq(cryptoResearchTable.kind, "digest")).orderBy(desc(cryptoResearchTable.createdAt)).limit(1);
  const rumors = await db.select().from(cryptoResearchTable).where(eq(cryptoResearchTable.kind, "rumor")).orderBy(desc(cryptoResearchTable.createdAt)).limit(15);
  res.json({ enabled: hasAnthropicKey(), digest: digest ?? null, rumors });
});

// POST /research/digest — research the edge again now (takes a minute or two).
router.post("/research/digest", async (_req: Request, res: Response) => {
  if (!hasAnthropicKey()) {
    res.status(503).json({ error: "Set ANTHROPIC_API_KEY in Railway to turn on the research analyst." });
    return;
  }
  void runDigest();
  res.json({ ok: true, message: "Researching; results in a minute or two." });
});

// POST /api/admin/cryptobot/paper/reset — wipe paper positions and start over.
router.post("/paper/reset", async (_req: Request, res: Response) => {
  await db.delete(cryptoPositionsTable).where(eq(cryptoPositionsTable.mode, "paper"));
  await logCryptoEvent("settings", "Paper account reset");
  res.json({ ok: true });
});

export default router;
