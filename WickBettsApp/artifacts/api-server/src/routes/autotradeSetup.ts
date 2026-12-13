// /api/admin/autotrade/setup — first-time setup guides and the automated
// trading terms. Admin-only (mounted after requireAdmin in autotrade.ts).
//
//   GET  /              the step-by-step guide for each bot (Prop bot, Futures,
//                       Crypto), every step checked against the real state
//   GET  /terms         the terms text, version, fingerprint, and whether you accepted
//   POST /terms/accept  { typedName, fingerprint, agree: true }

import { keyRing, transportRequired, transportStats } from "../lib/postq/sealedTransport.js";
import { postqStatus } from "../services/postqNode.js";
import { Router, type Request, type Response } from "express";
import { db, autotradeAccountsTable, autotradeCopyGroupsTable, autotradeStrategiesTable, type AutotradeAccount } from "../lib/db.js";
import { encryptionKeySource, hasEncryptionKey } from "../lib/secretBox.js";
import { tvOauthConfig } from "../services/autotrade/tradovate.js";
import { allPropLanes, tradableLanes } from "../services/autotrade/propfirm/lanes.js";
import { pendingCountFor } from "../services/autotrade/connectPending.js";
import { autotradeEnabled, liveTradingAllowed } from "../services/autotrade/runner.js";
import { connectionTestStatus, cryptoBotServerEnabled, cryptoLiveAllowed, feedStatus, loadCryptoSettings } from "../services/crypto/cryptoRunner.js";
import { playbookStage } from "../services/crypto/shadow.js";
import { getBotMode } from "../services/botMode.js";
import { buildGuides } from "../services/autotrade/setupGuide.js";
import { TERMS_SECTIONS, TERMS_TITLE, TERMS_VERSION, latestAcceptance, recordAcceptance, termsAccepted, termsFingerprint, validSignature } from "../services/autotrade/terms.js";

const router = Router();
const userIdOf = (req: Request) => String((req as { dbUser?: { id?: unknown } }).dbUser?.id ?? "");

router.get("/", async (req: Request, res: Response) => {
  const me = userIdOf(req);
  const [accounts, strategies, groups, lanes, crypto, mode, propMode, accepted] = await Promise.all([
    db.select().from(autotradeAccountsTable) as Promise<AutotradeAccount[]>,
    db.select({ accountId: autotradeStrategiesTable.accountId, enabled: autotradeStrategiesTable.enabled, managed: autotradeStrategiesTable.managed }).from(autotradeStrategiesTable),
    db.select().from(autotradeCopyGroupsTable),
    allPropLanes().catch(() => []),
    loadCryptoSettings().catch(() => null),
    getBotMode("crypto").catch(() => "demo" as const),
    getBotMode("prop").catch(() => "demo" as const),
    termsAccepted(me),
  ]);
  const oauth = tvOauthConfig();
  const stages: Record<string, string> = {};
  for (const id of ["majors", "new_launch", "trending"] as const) stages[id] = await playbookStage(id).catch(() => "unknown");
  res.json(
    buildGuides({
      termsAccepted: accepted,
      mode,
      propMode,
      server: {
        encryptionKey: hasEncryptionKey(),
        encryptionKeyDerived: encryptionKeySource() === "derived",
        postq: { configured: postqStatus.configured, registered: postqStatus.registered, lastHandshakeAt: postqStatus.lastHandshakeAt, error: postqStatus.lastError },
        transport: await keyRing()
          .then((r) => ({ fingerprint: r.active.fingerprint, source: r.source, required: transportRequired(), sealed: transportStats.sealed, plainSensitive: transportStats.plainSensitive }))
          .catch(() => ({ fingerprint: null, source: null, required: transportRequired(), sealed: transportStats.sealed, plainSensitive: transportStats.plainSensitive })),
        autotradeEnabled: autotradeEnabled(),
        allowLive: liveTradingAllowed(),
        tradovateOauth: oauth.configured,
        tradovateRedirectUri: oauth.redirectUri,
        databento: Boolean(process.env.DATABENTO_API_KEY?.trim()),
        tradelockerDeveloperKey: Boolean(process.env.TRADELOCKER_DEVELOPER_API_KEY?.trim()),
        cryptoEnabled: cryptoBotServerEnabled(),
        cryptoLive: cryptoLiveAllowed(),
        solanaRpc: Boolean(process.env.SOLANA_RPC_URL?.trim()),
      },
      accounts: accounts.map((a) => ({
        id: a.id,
        label: a.label,
        provider: a.provider,
        environment: a.environment,
        enabled: a.enabled,
        oauth: a.provider === "tradovate" && !a.apiKeyId,
        signedIn: a.provider !== "tradovate" || Boolean(a.apiKeyId) || Boolean(a.sessionCiphertext),
        propFirm: a.propFirm,
        propPhase: a.propPhase,
      })),
      gradedAccounts: [...new Set(strategies.filter((s: { managed: boolean; enabled: boolean }) => s.managed && s.enabled).map((s: { accountId: string }) => s.accountId))],
      propLanesTradable: tradableLanes(lanes as any, "eval").length,
      propLanesTotal: lanes.length,
      pendingSignIns: pendingCountFor(me),
      copyGroups: groups.map((g: any) => ({ kind: g.kind, enabled: g.enabled })),
      crypto: crypto
        ? {
            enabled: crypto.enabled,
            wallet: Boolean(crypto.walletSecretCiphertext),
            backedUp: Boolean(crypto.walletBackedUpAt),
            mfa: Boolean(crypto.mfaEnabled),
            owner: Boolean(crypto.ownerWalletVerifiedAt),
            feedConnected: feedStatus().connected,
            lastTest: connectionTestStatus(),
            pumpportalKey: Boolean(process.env.PUMPPORTAL_API_KEY?.trim()),
            stages,
          }
        : null,
    }),
  );
});

router.get("/terms", async (req: Request, res: Response) => {
  const me = userIdOf(req);
  const last = await latestAcceptance(me);
  res.json({
    title: TERMS_TITLE,
    version: TERMS_VERSION,
    fingerprint: termsFingerprint(),
    sections: TERMS_SECTIONS,
    accepted: await termsAccepted(me),
    acceptance: last ? { version: last.version, typedName: last.typedName, acceptedAt: last.acceptedAt } : null,
  });
});

router.post("/terms/accept", async (req: Request, res: Response) => {
  const b = req.body ?? {};
  if (b.agree !== true) {
    res.status(400).json({ error: "Tick the box to agree to the terms" });
    return;
  }
  if (b.fingerprint !== termsFingerprint()) {
    res.status(409).json({ error: "The terms changed while you were reading. Read the new version and accept again.", fingerprint: termsFingerprint() });
    return;
  }
  const name = validSignature(b.typedName);
  if (!name) {
    res.status(400).json({ error: "Type your full name to sign" });
    return;
  }
  const fwd = String(req.headers["x-forwarded-for"] ?? "").split(",")[0]?.trim();
  const row = await recordAcceptance({ userId: userIdOf(req), typedName: name, ip: fwd || req.socket.remoteAddress || null, userAgent: String(req.headers["user-agent"] ?? "") || null });
  res.status(201).json({ ok: true, version: row.version, acceptedAt: new Date().toISOString() });
});

export default router;
