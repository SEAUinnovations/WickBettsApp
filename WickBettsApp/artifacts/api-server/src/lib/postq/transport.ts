// Vendored verbatim from SEAUinnovations/PostQ packages/crypto/src/transport.ts (commit 88f2291).
// Do not edit here: change PostQ, then copy. postqTransport.test.ts checks the wire format.

/**
 * PostQ sealed transport (v1): post-quantum payload encryption on top of TLS.
 *
 * Every sealed request encapsulates a fresh ML-KEM-768 shared secret to the PostQ server's published
 * transport key, derives one AES-256-GCM key per direction with HKDF-SHA256, and encrypts the
 * credentials (Authorization) and body inside the envelope. A recorded TLS session — even one broken
 * later by a quantum computer — reveals neither API keys nor payloads. Method, path, timestamp, nonce
 * and key id are authenticated; the server rejects stale timestamps and replayed nonces.
 *
 * Dependency-free except node:crypto and an injected KEM, so the exact same file ships in
 * @postq/crypto (server) and @postq/sdk (client). A test keeps the copies identical.
 */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

export const TRANSPORT_VERSION = 1;
/** Request/response header marking a sealed exchange. */
export const SEALED_HEADER = 'x-postq-sealed';
/** For requests without a body (GET), the envelope travels in this header as base64url JSON. */
export const ENVELOPE_HEADER = 'x-postq-envelope';
/** Requests older or newer than this are rejected. */
export const MAX_SKEW_MS = 5 * 60_000;

export interface TransportKem {
  encapsulate(publicKey: Uint8Array): Promise<{ cipherText: Uint8Array; sharedSecret: Uint8Array }>;
  decapsulate(cipherText: Uint8Array, secretKey: Uint8Array): Promise<Uint8Array>;
}

/** What GET /.well-known/postq-transport publishes. */
export interface TransportKeyInfo {
  version: 1;
  algorithm: 'ML-KEM-768+HKDF-SHA256+AES-256-GCM';
  kid: string;
  publicKey: string;
  fingerprint: string;
}

export interface SealedEnvelope {
  v: 1;
  kid: string;
  /** ML-KEM-768 ciphertext, base64 */
  kem: string;
  ts: number;
  /** 16 random bytes, base64url: HKDF salt and replay nonce */
  nonce: string;
  iv: string;
  /** AES-256-GCM(JSON { a?: authorization, b?: body }) + tag, base64 */
  data: string;
}

export interface SealedResponse {
  v: 1;
  iv: string;
  data: string;
}

const b64 = (u: Uint8Array) => Buffer.from(u).toString('base64');

/** Canonical decoding only: one byte string has exactly one accepted encoding (no trailing junk). */
function strictDecode(s: string, enc: 'base64' | 'base64url'): Buffer {
  const buf = Buffer.from(s, enc);
  if (buf.toString(enc) !== s) throw new TransportError('non-canonical encoding');
  return buf;
}

function deriveKeys(sharedSecret: Uint8Array, nonce: Buffer) {
  const okm = Buffer.from(hkdfSync('sha256', sharedSecret, nonce, 'postq/v1/transport', 64));
  return { req: okm.subarray(0, 32), res: okm.subarray(32, 64) };
}

function gcmSeal(key: Buffer, aad: string, plaintext: Buffer) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
  c.setAAD(Buffer.from(aad));
  return {
    iv: iv.toString('base64'),
    data: Buffer.concat([c.update(plaintext), c.final(), c.getAuthTag()]).toString('base64'),
  };
}

function gcmOpen(key: Buffer, aad: string, ivB64: string, dataB64: string) {
  const iv = strictDecode(ivB64, 'base64');
  const data = strictDecode(dataB64, 'base64');
  if (iv.length !== 12 || data.length < 16) throw new TransportError('malformed sealed payload');
  const d = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(data.subarray(data.length - 16));
  try {
    return Buffer.concat([d.update(data.subarray(0, data.length - 16)), d.final()]);
  } catch {
    throw new TransportError('sealed payload failed authentication');
  }
}

const requestAad = (method: string, path: string, e: Pick<SealedEnvelope, 'ts' | 'nonce' | 'kid'>) =>
  `postq/v1/req|${method.toUpperCase()}|${path}|${e.ts}|${e.nonce}|${e.kid}`;
const responseAad = (nonce: string, status: number) => `postq/v1/res|${nonce}|${status}`;

export class TransportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TransportError';
  }
}

/** Client side: seal one request. Returns the envelope and a function that opens the response. */
export async function sealRequest(
  kem: TransportKem,
  server: { kid: string; publicKey: Uint8Array },
  req: { method: string; path: string; authorization?: string; body?: unknown },
  now = Date.now(),
) {
  const { cipherText, sharedSecret } = await kem.encapsulate(server.publicKey);
  const nonceBytes = randomBytes(16);
  const keys = deriveKeys(sharedSecret, nonceBytes);
  sharedSecret.fill(0);
  const head = {
    v: 1 as const,
    kid: server.kid,
    kem: b64(cipherText),
    ts: now,
    nonce: nonceBytes.toString('base64url'),
  };
  const inner = Buffer.from(JSON.stringify({ a: req.authorization, b: req.body }));
  const { iv, data } = gcmSeal(keys.req, requestAad(req.method, req.path, head), inner);
  const envelope: SealedEnvelope = { ...head, iv, data };
  return {
    envelope,
    /** Open the server's sealed response for this request. */
    openResponse(status: number, sealed: SealedResponse): unknown {
      if (sealed?.v !== 1) throw new TransportError('response is not sealed');
      const text = gcmOpen(keys.res, responseAad(envelope.nonce, status), sealed.iv, sealed.data).toString(
        'utf8',
      );
      return text.length ? JSON.parse(text) : null;
    },
  };
}

export function isEnvelope(x: unknown): x is SealedEnvelope {
  const e = x as SealedEnvelope;
  return (
    !!e &&
    e.v === 1 &&
    typeof e.kid === 'string' &&
    typeof e.kem === 'string' &&
    typeof e.ts === 'number' &&
    typeof e.nonce === 'string' &&
    typeof e.iv === 'string' &&
    typeof e.data === 'string'
  );
}

/**
 * Server side: open one sealed request. `seenNonce` must atomically record the nonce and return
 * true if it was already used (replay). Throws TransportError on anything wrong.
 */
export async function openRequest(
  kem: TransportKem,
  keys: (kid: string) => Uint8Array | undefined,
  envelope: unknown,
  req: { method: string; path: string },
  seenNonce: (nonce: string) => Promise<boolean>,
  now = Date.now(),
) {
  if (!isEnvelope(envelope)) throw new TransportError('malformed envelope');
  if (Math.abs(now - envelope.ts) > MAX_SKEW_MS) throw new TransportError('stale or future timestamp');
  const nonce = strictDecode(envelope.nonce, 'base64url');
  if (nonce.length !== 16) throw new TransportError('bad nonce');
  const secretKey = keys(envelope.kid);
  if (!secretKey) throw new TransportError(`unknown transport key "${envelope.kid}"`);
  const ct = new Uint8Array(strictDecode(envelope.kem, 'base64'));
  if (ct.length !== 1088) throw new TransportError('bad KEM ciphertext');
  const shared = await kem.decapsulate(ct, secretKey);
  const k = deriveKeys(shared, nonce);
  shared.fill(0);
  // Authenticate before recording the nonce, so garbage can't burn nonces.
  const inner = JSON.parse(
    gcmOpen(k.req, requestAad(req.method, req.path, envelope), envelope.iv, envelope.data).toString('utf8'),
  ) as {
    a?: string;
    b?: unknown;
  };
  if (await seenNonce(envelope.nonce)) throw new TransportError('replayed request');
  return {
    authorization: typeof inner.a === 'string' ? inner.a : undefined,
    body: inner.b,
    /** Seal the response body (already-serialized JSON text, or '' for none). */
    sealResponse(status: number, text: string): SealedResponse {
      return { v: 1, ...gcmSeal(k.res, responseAad(envelope.nonce, status), Buffer.from(text, 'utf8')) };
    },
  };
}
