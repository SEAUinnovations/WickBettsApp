// WickBetts as a SEAU PostQ node.
//
// With POSTQ_API_KEY (an organization key from seaupostq.com → Dashboard → API
// keys), this server:
//   - keeps one ML-KEM-768 node key pair (secret encrypted in postq_node),
//   - registers its public key with PostQ once,
//   - runs a post-quantum handshake at startup and before each session key
//     expires (PostQ encapsulates to our key; we decapsulate locally),
//   - sends heartbeats so it shows live in the PostQ dashboard,
//   - records security events (LIVE switches, wallet and two-factor actions,
//     real-money tests, sealed-transport rejections, key moves) in PostQ's
//     signed audit log. Messages are scrubbed of secrets before they leave.
// Every call to PostQ itself uses PostQ sealed transport (ML-KEM-768 inside TLS).
// Without POSTQ_API_KEY nothing here runs; the app ↔ server sealed transport
// (lib/postq/sealedTransport.ts) works either way.

import { eq } from "drizzle-orm";
import { db, postqNodeTable } from "../lib/db.js";
import { logger } from "../lib/logger.js";
import { decryptSecret, encryptSecret } from "../lib/secretBox.js";
import { PostQ, PostQError, type LogLevel, type NodeKeys } from "../lib/postq/sdk.js";

const NODE_ROW = "api";
const LABEL = process.env.POSTQ_NODE_LABEL?.trim() || "wickbetts-api";

export const postqStatus = {
  configured: false,
  registered: false,
  fingerprint: null as string | null,
  nodeId: null as string | null,
  lastHandshakeAt: null as string | null,
  sessionExpiresAt: null as string | null,
  handshakeMs: null as number | null,
  lastError: null as string | null,
};

let client: PostQ | null = null;
let keys: NodeKeys | null = null;
let stopMonitoring: (() => void) | null = null;
let rotateTimer: ReturnType<typeof setTimeout> | null = null;

export const postqConfigured = () => Boolean(process.env.POSTQ_API_KEY?.trim());

async function loadOrCreateKeys(): Promise<NodeKeys> {
  const [row] = (await db.select().from(postqNodeTable).where(eq(postqNodeTable.id, NODE_ROW))) as Array<typeof postqNodeTable.$inferSelect>;
  if (row) {
    postqStatus.nodeId = row.nodeId;
    postqStatus.registered = Boolean(row.nodeId);
    return { algorithm: "ML-KEM-768", publicKey: row.publicKey, secretKey: decryptSecret(row.secretKeyCiphertext), fingerprint: row.fingerprint };
  }
  const k = await PostQ.generateNodeKeys();
  await db.insert(postqNodeTable).values({ id: NODE_ROW, publicKey: k.publicKey, secretKeyCiphertext: encryptSecret(k.secretKey), fingerprint: k.fingerprint }).onConflictDoNothing();
  // Another boot may have won the insert: read back what is stored.
  const [stored] = (await db.select().from(postqNodeTable).where(eq(postqNodeTable.id, NODE_ROW))) as Array<typeof postqNodeTable.$inferSelect>;
  return { algorithm: "ML-KEM-768", publicKey: stored!.publicKey, secretKey: decryptSecret(stored!.secretKeyCiphertext), fingerprint: stored!.fingerprint };
}

async function setRow(patch: Partial<typeof postqNodeTable.$inferInsert>) {
  await db.update(postqNodeTable).set({ ...patch, updatedAt: new Date() }).where(eq(postqNodeTable.id, NODE_ROW));
}

async function handshakeNow(): Promise<void> {
  if (!client || !keys) return;
  const started = Date.now();
  try {
    const s = await client.handshake(keys);
    s.sessionKey.fill(0); // the handshake proves the PQ identity; the key itself isn't kept
    postqStatus.lastHandshakeAt = new Date().toISOString();
    postqStatus.sessionExpiresAt = s.expiresAt.toISOString();
    postqStatus.handshakeMs = Date.now() - started;
    postqStatus.lastError = null;
    await setRow({ lastHandshakeAt: new Date(), lastError: null });
    // Rotate 10 minutes before the session expires (at least every hour, at most every 12 h).
    const ms = Math.min(12 * 3_600_000, Math.max(3_600_000, s.expiresAt.getTime() - Date.now() - 10 * 60_000));
    schedule(ms);
  } catch (err) {
    postqStatus.lastError = err instanceof Error ? err.message : String(err);
    await setRow({ lastError: postqStatus.lastError.slice(0, 500) }).catch(() => undefined);
    logger.warn(`[postq] handshake failed: ${postqStatus.lastError}`);
    schedule(5 * 60_000);
  }
}

function schedule(ms: number) {
  if (rotateTimer) clearTimeout(rotateTimer);
  rotateTimer = setTimeout(() => void handshakeNow(), ms);
  rotateTimer.unref?.();
}

/** Start the PostQ node (no-op without POSTQ_API_KEY). Never throws. */
export async function startPostqNode(): Promise<void> {
  postqStatus.configured = postqConfigured();
  if (!postqStatus.configured) return;
  try {
    client = new PostQ({
      apiKey: process.env.POSTQ_API_KEY!.trim(),
      ...(process.env.POSTQ_BASE_URL?.trim() ? { baseUrl: process.env.POSTQ_BASE_URL.trim() } : {}),
      ...(process.env.POSTQ_TRANSPORT_FINGERPRINT?.trim() ? { transportKeyFingerprint: process.env.POSTQ_TRANSPORT_FINGERPRINT.trim() } : {}),
      transport: "sealed",
    });
    keys = await loadOrCreateKeys();
    postqStatus.fingerprint = keys.fingerprint;
    if (!postqStatus.registered) {
      try {
        const node = await client.registerNode(keys, { label: LABEL });
        postqStatus.nodeId = node.id;
        postqStatus.registered = true;
        await setRow({ nodeId: node.id, registeredAt: new Date() });
      } catch (err) {
        // Already registered (e.g. the row was restored): find it by fingerprint.
        if (err instanceof PostQError && err.status === 409) {
          const found = (await client.listNodes()).find((n) => n.fingerprint === keys!.fingerprint);
          if (found) {
            postqStatus.nodeId = found.id;
            postqStatus.registered = true;
            await setRow({ nodeId: found.id, registeredAt: new Date(found.registeredAt) });
          }
        } else throw err;
      }
    }
    await handshakeNow();
    stopMonitoring?.();
    stopMonitoring = client.startMonitoring(keys, { intervalMs: 60_000, onError: (err) => logger.warn(`[postq] heartbeat: ${err instanceof Error ? err.message : String(err)}`) });
    securityEvent("info", "WickBetts API started", { fingerprint: keys.fingerprint.slice(0, 16) });
    logger.info(`[postq] node ${postqStatus.nodeId ?? "?"} (${keys.fingerprint.slice(0, 12)}…) registered; handshake ${postqStatus.lastError ? "failed" : "ok"}`);
  } catch (err) {
    postqStatus.lastError = err instanceof Error ? err.message : String(err);
    logger.warn(`[postq] not started: ${postqStatus.lastError}`);
  }
}

/** Record a security event in PostQ's audit log (scrubbed; batched; never throws). */
export function securityEvent(level: LogLevel, message: string, context?: Record<string, unknown>): void {
  try {
    if (client && keys) client.log(level, message, context, keys);
  } catch {
    // Audit logging must never take a request down.
  }
}

export async function stopPostqNode(): Promise<void> {
  stopMonitoring?.();
  if (rotateTimer) clearTimeout(rotateTimer);
  await client?.flush().catch(() => undefined);
}
