// PostQ sealed transport for the WickBetts API (same wire format as PostQ's
// own API, transport.ts vendored from SEAUinnovations/PostQ).
//
// The app seals sensitive requests to this server's ML-KEM-768 transport key:
// a fresh post-quantum key encapsulation per request, HKDF-SHA256 per
// direction, AES-256-GCM. The Authorization header (the Clerk session token)
// and the body ride inside the envelope; method, path, time, nonce and key id
// are authenticated; stale times and replayed nonces are refused; the response
// is sealed with the same request's key. A recorded TLS session, even one
// broken later by a quantum computer, reveals no tokens, broker passwords,
// wallet keys or two-factor secrets.
//
// Keys: POSTQ_TRANSPORT_KEYS = "<kid>:<base64 64-byte seed>[,<old kid>:<seed>…]"
// (first is active; keep the old one listed for a day after rotating). Without
// it, one key is derived from AUTOTRADE_ENCRYPTION_KEY (or CLERK_SECRET_KEY).
//
// POSTQ_TRANSPORT_REQUIRED=true refuses unsealed requests on SENSITIVE routes
// (426 transport_required). Off by default so older app builds keep working.

import { createHash, createHmac } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import { ENVELOPE_HEADER, SEALED_HEADER, TransportError, openRequest, type TransportKem, type TransportKeyInfo } from "./transport.js";

type MlKem = (typeof import("@noble/post-quantum/ml-kem.js"))["ml_kem768"];
let mlkem: Promise<MlKem> | undefined;
export const loadMlKem = () => (mlkem ??= import("@noble/post-quantum/ml-kem.js").then((m) => m.ml_kem768));

export const kem: TransportKem = {
  async encapsulate(publicKey) {
    return (await loadMlKem()).encapsulate(publicKey);
  },
  async decapsulate(cipherText, secretKey) {
    return (await loadMlKem()).decapsulate(cipherText, secretKey);
  },
};

export const fingerprintOf = (publicKey: Uint8Array) => createHash("sha256").update(publicKey).digest("hex");

/** Parse "kid:base64seed,…"; first entry is active. */
export function parseTransportKeys(spec: string): Array<{ kid: string; seed: Buffer }> {
  const out = spec
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((part) => {
      const i = part.indexOf(":");
      const kid = part.slice(0, i);
      const seed = Buffer.from(part.slice(i + 1), "base64");
      if (i < 1 || !/^[A-Za-z0-9_-]{1,16}$/.test(kid)) throw new Error("POSTQ_TRANSPORT_KEYS: entries are <kid>:<base64 seed>");
      if (seed.length !== 64) throw new Error(`POSTQ_TRANSPORT_KEYS: seed "${kid}" must be 64 bytes`);
      return { kid, seed };
    });
  if (!out.length) throw new Error("POSTQ_TRANSPORT_KEYS is empty");
  return out;
}

/** Routes whose plaintext would hurt if a recorded session were ever decrypted. */
export const SENSITIVE: RegExp[] = [
  /^\/api\/admin\/autotrade\/accounts/, // broker logins (TradeLocker passwords, API secrets), Tradovate sign-out
  /^\/api\/admin\/autotrade\/connect\//, // accounts parked after a broker sign-in
  /^\/api\/admin\/autotrade\/tradovate\//, // Tradovate sign-in start
  /^\/api\/admin\/autotrade\/copy/, // copy-trading groups
  /^\/api\/admin\/autotrade\/setup\/terms/, // signed risk agreement
  /^\/api\/admin\/cryptobot\/(wallet|mfa|owner|settings|smoke-test)/, // bot wallet, two-factor, owner wallet, real-money test
  /^\/api\/admin\/robinhood\/(?!oauth\/callback)/, // Robinhood sign-in (its OAuth callback is a browser redirect)
  /^\/api\/admin\/mode/, // DEMO/LIVE switches and evaluation thresholds
];
export const isSensitive = (path: string) => SENSITIVE.some((r) => r.test(path));
/** "Required" applies to requests that change something; GETs (and browser OAuth redirects) are sealed when the app can. */
export const mustBeSealed = (method: string, path: string) => !["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase()) && isSensitive(path);

interface KeyRing {
  active: TransportKeyInfo;
  secret: Map<string, Uint8Array>;
  source: "env" | "derived";
}

let ring: Promise<KeyRing> | undefined;

async function buildRing(): Promise<KeyRing> {
  const spec = process.env.POSTQ_TRANSPORT_KEYS?.trim();
  let entries: Array<{ kid: string; seed: Buffer }>;
  let source: KeyRing["source"] = "env";
  if (spec) entries = parseTransportKeys(spec);
  else {
    const base = process.env.AUTOTRADE_ENCRYPTION_KEY?.trim() || process.env.CLERK_SECRET_KEY?.trim();
    if (!base) throw new Error("PostQ transport needs POSTQ_TRANSPORT_KEYS (or AUTOTRADE_ENCRYPTION_KEY) to derive its key");
    entries = [{ kid: "d1", seed: createHmac("sha512", base).update("wickbetts/postq/v1/transport-key").digest() }];
    source = "derived";
  }
  const m = await loadMlKem();
  const secret = new Map<string, Uint8Array>();
  let active: TransportKeyInfo | undefined;
  for (const [i, e] of entries.entries()) {
    const kp = m.keygen(new Uint8Array(e.seed));
    secret.set(e.kid, kp.secretKey);
    if (i === 0) active = { version: 1, algorithm: "ML-KEM-768+HKDF-SHA256+AES-256-GCM", kid: e.kid, publicKey: Buffer.from(kp.publicKey).toString("base64"), fingerprint: fingerprintOf(kp.publicKey) };
  }
  return { active: active!, secret, source };
}

export const keyRing = () => (ring ??= buildRing());
/** Tests and key rotation. */
export const _resetKeyRing = () => {
  ring = undefined;
};

/** Replay window: a nonce is accepted once per 10 minutes (single server instance). */
const seen = new Map<string, number>();
export async function seenNonce(nonce: string, now = Date.now()): Promise<boolean> {
  if (seen.size > 50_000) for (const [k, t] of seen) if (now - t > 600_000) seen.delete(k);
  const t = seen.get(nonce);
  if (t !== undefined && now - t <= 600_000) return true;
  seen.set(nonce, now);
  return false;
}

export const transportRequired = () => process.env.POSTQ_TRANSPORT_REQUIRED === "true";

/** Counters for the status endpoint and security log. */
export const transportStats = { sealed: 0, rejected: 0, plainSensitive: 0, lastRejectAt: 0, lastReject: null as string | null };

/** GET /.well-known/postq-transport */
export async function transportInfoHandler(_req: Request, res: Response) {
  try {
    res.setHeader("Cache-Control", "public, max-age=300");
    res.json((await keyRing()).active);
  } catch (err) {
    res.status(503).json({ error: err instanceof Error ? err.message : "transport key unavailable" });
  }
}

/**
 * Opens sealed requests (x-postq-sealed: v1) before Clerk and the routers:
 * Authorization and body come out of the envelope, and the response is sealed.
 */
export function sealedTransport(onReject?: (path: string, reason: string) => void) {
  return async (req: Request, res: Response, next: NextFunction) => {
    const path = req.originalUrl;
    if (!req.headers[SEALED_HEADER]) {
      if (mustBeSealed(req.method, path)) {
        transportStats.plainSensitive++;
        if (transportRequired()) {
          res.status(426).json({ code: "transport_required", error: "This server requires PostQ sealed transport for this request. Update the app." });
          return;
        }
      }
      return next();
    }

    let envelope: unknown = req.body;
    const header = req.headers[ENVELOPE_HEADER];
    if (typeof header === "string") {
      try {
        envelope = JSON.parse(Buffer.from(header, "base64url").toString("utf8"));
      } catch {
        envelope = undefined;
      }
    }

    let opened: Awaited<ReturnType<typeof openRequest>>;
    try {
      const r = await keyRing();
      opened = await openRequest(kem, (kid) => r.secret.get(kid), envelope, { method: req.method, path }, seenNonce);
    } catch (err) {
      const message = err instanceof TransportError ? err.message : "Could not open sealed request";
      transportStats.rejected++;
      transportStats.lastRejectAt = Date.now();
      transportStats.lastReject = message;
      onReject?.(path, message);
      res.status(400).json({ code: /unknown transport key/.test(message) ? "transport_key_unknown" : "transport_invalid", error: message });
      return;
    }
    transportStats.sealed++;

    if (opened.authorization) req.headers.authorization = opened.authorization;
    else delete req.headers.authorization;
    delete req.headers[ENVELOPE_HEADER];
    req.body = opened.body ?? {};
    (req as Request & { postqSealed?: boolean }).postqSealed = true;

    const send = res.send.bind(res);
    res.send = (body?: unknown) => {
      const text = body === undefined || body === null ? "" : typeof body === "string" ? body : Buffer.isBuffer(body) ? body.toString("utf8") : JSON.stringify(body);
      res.setHeader(SEALED_HEADER, "v1");
      res.setHeader("content-type", "application/json; charset=utf-8");
      return send(JSON.stringify(opened.sealResponse(res.statusCode, text)));
    };
    next();
  };
}
