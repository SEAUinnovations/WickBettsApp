// Solana primitives with no extra packages: base58, ed25519 keypairs (Node's
// built-in crypto) and signing the transactions PumpPortal builds.
// Pure except for the crypto calls; tested in solana.test.ts.

import { createPrivateKey, createPublicKey, generateKeyPairSync, sign as edSign, verify as edVerify, type KeyObject } from "node:crypto";

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
const INDEX = new Map([...ALPHABET].map((c, i) => [c, i]));

export function base58Encode(bytes: Uint8Array): string {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++;
  const digits: number[] = [];
  for (let i = zeros; i < bytes.length; i++) {
    let carry = bytes[i]!;
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j]! << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  return "1".repeat(zeros) + digits.reverse().map((d) => ALPHABET[d]).join("");
}

export function base58Decode(s: string): Uint8Array {
  const str = s.trim();
  let zeros = 0;
  while (zeros < str.length && str[zeros] === "1") zeros++;
  const bytes: number[] = [];
  for (let i = zeros; i < str.length; i++) {
    const v = INDEX.get(str[i]!);
    if (v === undefined) throw new Error("Not valid base58");
    let carry = v;
    for (let j = 0; j < bytes.length; j++) {
      carry += bytes[j]! * 58;
      bytes[j] = carry & 0xff;
      carry >>= 8;
    }
    while (carry > 0) {
      bytes.push(carry & 0xff);
      carry >>= 8;
    }
  }
  return Uint8Array.from([...new Array(zeros).fill(0), ...bytes.reverse()]);
}

// PKCS#8 / SPKI wrappers for a raw 32-byte Ed25519 key.
const PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

export interface SolanaKeypair {
  publicKey: string;
  privateKey: KeyObject;
}

/**
 * Accepts a Solana secret key as exported by Phantom/Solflare/solana-keygen:
 * base58 (64 bytes) or a JSON array of 64 numbers. Checks the public half
 * matches the seed, so a mistyped key is rejected instead of losing funds.
 */
export function keypairFromSecret(secret: string): SolanaKeypair {
  const t = secret.trim();
  let raw: Uint8Array;
  if (t.startsWith("[")) {
    const arr = JSON.parse(t) as unknown;
    if (!Array.isArray(arr) || !arr.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) throw new Error("Key array must be 64 numbers 0–255");
    raw = Uint8Array.from(arr as number[]);
  } else {
    raw = base58Decode(t);
  }
  if (raw.length !== 64 && raw.length !== 32) throw new Error(`Secret key must be 64 bytes (got ${raw.length})`);
  const seed = raw.subarray(0, 32);
  const privateKey = createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, Buffer.from(seed)]), format: "der", type: "pkcs8" });
  const spki = createPublicKey(privateKey).export({ format: "der", type: "spki" });
  const pub = new Uint8Array(spki.subarray(spki.length - 32));
  if (raw.length === 64 && Buffer.compare(Buffer.from(pub), Buffer.from(raw.subarray(32))) !== 0) {
    throw new Error("Secret key's public half doesn't match; check you copied the whole key");
  }
  return { publicKey: base58Encode(pub), privateKey };
}

/**
 * A brand-new Solana wallet. `secret` is the 64-byte secret key in base58,
 * the same format Phantom/Solflare import ("Import private key").
 */
export function generateKeypair(): { secret: string; publicKey: string } {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const seed = privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32);
  const pub = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  return { secret: base58Encode(Uint8Array.from([...seed, ...pub])), publicKey: base58Encode(Uint8Array.from(pub)) };
}

/** Reads a compact-u16 (Solana's short vector length). */
function readCompactU16(buf: Uint8Array, offset: number): { value: number; size: number } {
  let value = 0;
  let size = 0;
  for (;;) {
    const b = buf[offset + size];
    if (b === undefined) throw new Error("Truncated transaction");
    value |= (b & 0x7f) << (7 * size);
    size++;
    if ((b & 0x80) === 0) break;
    if (size > 3) throw new Error("Bad compact-u16");
  }
  return { value, size };
}

export interface ParsedTx {
  numSignatures: number;
  /** Byte offset where the message starts. */
  messageOffset: number;
  /** Required signers' public keys (base58), fee payer first. */
  signers: string[];
}

/** Parses the parts of a legacy or v0 transaction needed to sign it. */
export function parseTransaction(tx: Uint8Array): ParsedTx {
  const sigs = readCompactU16(tx, 0);
  const messageOffset = sigs.size + sigs.value * 64;
  let p = messageOffset;
  if (tx[p] === undefined) throw new Error("Truncated transaction");
  if (tx[p]! & 0x80) p += 1; // versioned message prefix
  const numRequired = tx[p]!;
  p += 3; // header: required sigs, readonly signed, readonly unsigned
  const keys = readCompactU16(tx, p);
  p += keys.size;
  const signers: string[] = [];
  for (let i = 0; i < Math.min(numRequired, keys.value); i++) {
    const k = tx.subarray(p + i * 32, p + (i + 1) * 32);
    if (k.length !== 32) throw new Error("Truncated account keys");
    signers.push(base58Encode(k));
  }
  if (numRequired !== sigs.value) throw new Error("Signature count doesn't match the message header");
  return { numSignatures: sigs.value, messageOffset, signers };
}

/**
 * Signs a serialized transaction in place for our wallet. Refuses unless our
 * key is the fee payer and the only signer, so a malformed or tampered
 * transaction from the API can't be signed blindly.
 */
export function signTransaction(tx: Uint8Array, kp: SolanaKeypair): { signed: Uint8Array; signature: string } {
  const parsed = parseTransaction(tx);
  if (parsed.signers[0] !== kp.publicKey) throw new Error("Transaction's fee payer isn't the bot wallet");
  if (parsed.numSignatures !== 1) throw new Error(`Transaction needs ${parsed.numSignatures} signers; expected only the bot wallet`);
  const message = tx.subarray(parsed.messageOffset);
  const sig = edSign(null, message, kp.privateKey);
  const out = Uint8Array.from(tx);
  const sigStart = readCompactU16(tx, 0).size;
  out.set(sig, sigStart);
  return { signed: out, signature: base58Encode(sig) };
}

export const LAMPORTS_PER_SOL = 1_000_000_000;

const SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/**
 * True when `signature` (base58 or base64, 64 bytes) is `address`'s ed25519
 * signature of `message`. Used to prove an admin owns a Phantom / MetaMask /
 * Solflare wallet (signMessage) without ever seeing its key.
 */
export function verifySolanaSignature(address: string, message: string, signature: string): boolean {
  try {
    const pub = base58Decode(address);
    if (pub.length !== 32) return false;
    let sig: Uint8Array;
    try {
      sig = base58Decode(signature);
    } catch {
      sig = new Uint8Array(Buffer.from(signature, "base64"));
    }
    if (sig.length !== 64) sig = new Uint8Array(Buffer.from(signature, "base64"));
    if (sig.length !== 64) return false;
    const key = createPublicKey({ key: Buffer.concat([SPKI_PREFIX, Buffer.from(pub)]), format: "der", type: "spki" });
    return edVerify(null, Buffer.from(message, "utf8"), key, Buffer.from(sig));
  } catch {
    return false;
  }
}

/** A Solana Pay transfer link (opens Phantom / Solflare / MetaMask to send SOL to `to`). */
export function solanaPayUrl(to: string, amountSol?: number, label = "Wick Betts bot wallet"): string {
  const q = new URLSearchParams();
  if (amountSol && amountSol > 0) q.set("amount", String(amountSol));
  q.set("label", label);
  q.set("message", "Fund the pump.fun bot");
  return `solana:${to}?${q.toString()}`;
}
