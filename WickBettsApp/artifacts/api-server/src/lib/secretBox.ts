// AES-256-GCM encryption for broker credentials at rest.
//
// Key: AUTOTRADE_ENCRYPTION_KEY, 32 random bytes as base64 or 64 hex chars.
// Generate one with:  openssl rand -base64 32
// Store it only in Railway variables. Losing or rotating it means the saved
// broker passwords can't be decrypted and the accounts must be reconnected.

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const VERSION = "v1";

function loadKey(): Buffer {
  const raw = process.env.AUTOTRADE_ENCRYPTION_KEY?.trim();
  if (!raw) throw new Error("AUTOTRADE_ENCRYPTION_KEY is not set");
  const key = /^[0-9a-fA-F]{64}$/.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
  if (key.length !== 32) throw new Error("AUTOTRADE_ENCRYPTION_KEY must decode to 32 bytes");
  return key;
}

export function hasEncryptionKey(): boolean {
  try {
    loadKey();
    return true;
  } catch {
    return false;
  }
}

export function encryptSecret(plaintext: string): string {
  const key = loadKey();
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString("base64"), tag.toString("base64"), ct.toString("base64")].join(":");
}

export function decryptSecret(payload: string): string {
  const [version, ivB64, tagB64, ctB64] = payload.split(":");
  if (version !== VERSION || !ivB64 || !tagB64 || !ctB64) throw new Error("Unrecognized secret format");
  const decipher = createDecipheriv("aes-256-gcm", loadKey(), Buffer.from(ivB64, "base64"));
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(ctB64, "base64")), decipher.final()]).toString("utf8");
}
