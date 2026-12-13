// Pure part of the secret re-key (rekey.ts); tested in rekeyValue.test.ts.

export type RekeyResult = { ok: true; value: string } | { ok: false; error: string };

/** Re-encrypts one "v1d" value with the current key, verified by a round trip. Pure apart from the crypto functions passed in. */
export function rekeyValue(ciphertext: string, dec: (c: string) => string, enc: (p: string) => string): RekeyResult {
  if (!ciphertext.startsWith("v1d:")) return { ok: false, error: "not a v1d value" };
  let plain: string;
  try {
    plain = dec(ciphertext);
  } catch (err) {
    return { ok: false, error: `can't decrypt with the Clerk-derived key: ${err instanceof Error ? err.message : String(err)}` };
  }
  const next = enc(plain);
  if (!next.startsWith("v1:")) return { ok: false, error: "the new value isn't encrypted with AUTOTRADE_ENCRYPTION_KEY" };
  if (dec(next) !== plain) return { ok: false, error: "round trip check failed" };
  return { ok: true, value: next };
}
