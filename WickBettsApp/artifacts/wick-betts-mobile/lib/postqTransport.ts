/**
 * PostQ sealed transport v1, client side, for React Native (no node:crypto).
 *
 * Same wire format as SEAU PostQ's transport.ts (packages/crypto), which the
 * WickBetts API vendors: a fresh ML-KEM-768 encapsulation to the server's
 * transport key per request, HKDF-SHA256 (salt = 16-byte nonce, info
 * "postq/v1/transport") into one AES-256-GCM key per direction, and AAD that
 * binds method, path, time, nonce and key id. The server test
 * (postqTransport.test.ts) seals with this file and opens with PostQ's code.
 *
 * Pure: randomness is passed in, so the same code runs in tests and the app.
 */
import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
import { gcm } from '@noble/ciphers/aes.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';

export const SEALED_HEADER = 'x-postq-sealed';
export const ENVELOPE_HEADER = 'x-postq-envelope';
export const ALGORITHM = 'ML-KEM-768+HKDF-SHA256+AES-256-GCM';

export type RandomBytes = (n: number) => Uint8Array;

export interface TransportKeyInfo {
  version: 1;
  algorithm: typeof ALGORITHM;
  kid: string;
  publicKey: string;
  fingerprint: string;
}

export interface SealedEnvelope {
  v: 1;
  kid: string;
  kem: string;
  ts: number;
  nonce: string;
  iv: string;
  data: string;
}

export interface SealedResponse {
  v: 1;
  iv: string;
  data: string;
}

// ── base64 (standard and url-safe, canonical) ───────────────────────────────
const ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const LOOKUP = new Map([...ALPHA].map((c, i) => [c, i]));

export function toBase64(u: Uint8Array, url = false): string {
  let out = '';
  for (let i = 0; i < u.length; i += 3) {
    const n = (u[i]! << 16) | ((u[i + 1] ?? 0) << 8) | (u[i + 2] ?? 0);
    out += ALPHA[(n >> 18) & 63]! + ALPHA[(n >> 12) & 63]!;
    out += i + 1 < u.length ? ALPHA[(n >> 6) & 63]! : '=';
    out += i + 2 < u.length ? ALPHA[n & 63]! : '=';
  }
  return url ? out.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '') : out;
}

export function fromBase64(s: string): Uint8Array {
  const std = s.replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
  const out: number[] = [];
  let buf = 0;
  let bits = 0;
  for (const c of std) {
    const v = LOOKUP.get(c);
    if (v === undefined) throw new Error('bad base64');
    buf = (buf << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buf >> bits) & 255);
    }
  }
  return new Uint8Array(out);
}

const utf8 = (s: string) => new TextEncoder().encode(s);
const fromUtf8 = (u: Uint8Array) => new TextDecoder().decode(u);

export function fingerprintHex(publicKey: Uint8Array): string {
  return [...sha256(publicKey)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Checks a published key: right algorithm, and the fingerprint really is sha256(publicKey). */
export function verifyKeyInfo(info: TransportKeyInfo, pins: string[] = []): { kid: string; publicKey: Uint8Array; fingerprint: string } {
  if (info?.version !== 1 || info.algorithm !== ALGORITHM) throw new Error('PostQ: unexpected transport key format');
  const publicKey = fromBase64(info.publicKey);
  if (publicKey.length !== 1184) throw new Error('PostQ: transport key is not ML-KEM-768');
  const fp = fingerprintHex(publicKey);
  if (fp !== info.fingerprint) throw new Error('PostQ: transport key fingerprint mismatch');
  if (pins.length && !pins.map((p) => p.toLowerCase()).includes(fp)) throw new Error(`PostQ: transport key ${fp.slice(0, 12)}… is not pinned`);
  return { kid: info.kid, publicKey, fingerprint: fp };
}

const requestAad = (method: string, path: string, e: Pick<SealedEnvelope, 'ts' | 'nonce' | 'kid'>) =>
  `postq/v1/req|${method.toUpperCase()}|${path}|${e.ts}|${e.nonce}|${e.kid}`;
const responseAad = (nonce: string, status: number) => `postq/v1/res|${nonce}|${status}`;

/** Seal one request. `path` must be exactly what the server sees (pathname + query). */
export function sealRequest(
  server: { kid: string; publicKey: Uint8Array },
  req: { method: string; path: string; authorization?: string; body?: unknown },
  random: RandomBytes,
  now = Date.now(),
): { envelope: SealedEnvelope; openResponse: (status: number, sealed: SealedResponse) => unknown } {
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(server.publicKey, random(32));
  const nonceBytes = random(16);
  const okm = hkdf(sha256, sharedSecret, nonceBytes, utf8('postq/v1/transport'), 64);
  sharedSecret.fill(0);
  const reqKey = okm.slice(0, 32);
  const resKey = okm.slice(32, 64);
  okm.fill(0);
  const head = { v: 1 as const, kid: server.kid, kem: toBase64(cipherText), ts: now, nonce: toBase64(nonceBytes, true) };
  const iv = random(12);
  const inner = utf8(JSON.stringify({ a: req.authorization, b: req.body }));
  const data = gcm(reqKey, iv, utf8(requestAad(req.method, req.path, head))).encrypt(inner);
  const envelope: SealedEnvelope = { ...head, iv: toBase64(iv), data: toBase64(data) };
  return {
    envelope,
    openResponse(status, sealed) {
      if (sealed?.v !== 1) throw new Error('PostQ: response is not sealed');
      const riv = fromBase64(sealed.iv);
      const rdata = fromBase64(sealed.data);
      if (riv.length !== 12 || rdata.length < 16) throw new Error('PostQ: malformed sealed response');
      let plain: Uint8Array;
      try {
        plain = gcm(resKey, riv, utf8(responseAad(envelope.nonce, status))).decrypt(rdata);
      } catch {
        throw new Error('PostQ: sealed response failed authentication');
      }
      const text = fromUtf8(plain);
      return text.length ? JSON.parse(text) : null;
    },
  };
}
