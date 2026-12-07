// AES-256-GCM encryption for broker credentials at rest.
//
// Key, in order of preference:
//   1. AUTOTRADE_ENCRYPTION_KEY: 32 random bytes as base64 or 64 hex chars
//      (openssl rand -base64 32). Ciphertexts are tagged "v1".
//   2. Otherwise a key derived (HKDF-SHA256) from CLERK_SECRET_KEY, which the
//      server always has, so connecting works with no extra setup. Tagged "v1d".
// The tag records which key encrypted each password, so adding
// AUTOTRADE_ENCRYPTION_KEY later doesn't break accounts saved before it.
// Rotating either secret means saved passwords can't be decrypted and the
// accounts must be reconnected.

import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

type KeyVersion = "v1" | "v1d";

function explicitKey(): Buffer | null {
  const raw = process.env.AUTOTRADE_ENCRYPTION_KEY?.trim();
  if (!raw) return null;
  const key = /^[0-9a-fA-F]{64}$/.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
  if (key.length !== 32) throw new Error("AUTOTRADE_ENCRYPTION_KEY must decode to 32 bytes");
  return key;
}

function derivedKey(): Buffer | null {
  const secret = process.env.CLERK_SECRET_KEY?.trim();
  if (!secret || secret.length < 16) return null;
  return Buffer.from(hkdfSync("sha256", secret, "wickbetts-autotrade", "broker-credentials v1", 32));
}

function keyFor(version: KeyVersion): Buffer {
  const key = version === "v1" ? explicitKey() : derivedKey();
  if (!key) {
    throw new Error(
      version === "v1"
        ? "AUTOTRADE_ENCRYPTION_KEY is not set (this password was saved with it)"
        : "CLERK_SECRET_KEY is not set (this password was saved with a key derived from it)",
    );
  }
  return key;
}

/** The key new secrets are encrypted with. */
function currentVersion(): KeyVersion {
  if (explicitKey()) return "v1";
  if (derivedKey()) return "v1d";
  throw new Error("No encryption key: set AUTOTRADE_ENCRYPTION_KEY (or CLERK_SECRET_KEY)");
}

export function hasEncryptionKey(): boolean {
  try {
    currentVersion();
    return true;
  } catch {
    return false;
  }
}

/** Which key is in use, for the admin screen. */
export function encryptionKeySource(): "explicit" | "derived" | "none" {
  try {
    return currentVersion() === "v1" ? "explicit" : "derived";
  } catch {
    return "none";
  }
}

export function encryptSecret(plaintext: string): string {
  const version = currentVersion();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", keyFor(version), iv);
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [version, iv.toString("base64"), tag.toString("base64"), ct.toString("base64")].join(":");
}

export function decryptSecret(payload: string): string {
  const [version, ivB64, tagB64, ctB64] = payload.split(":");
  if ((version !== "v1" && version !== "v1d") || !ivB64 || !tagB64 || !ctB64) throw new Error("Unrecognized secret format");
  const decipher = createDecipheriv("aes-256-gcm", keyFor(version), Buffer.from(ivB64, "base64"));
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(ctB64, "base64")), decipher.final()]).toString("utf8");
}
