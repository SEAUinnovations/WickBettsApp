import { test } from "node:test";
import assert from "node:assert/strict";
import { base32Decode, base32Encode, newTotpSecret, otpauthUri, totp, verifyTotp } from "./totp.js";

// RFC 6238 test secret "12345678901234567890" (SHA1).
const RFC = base32Encode(Buffer.from("12345678901234567890"));

test("matches RFC 6238 vectors (last 6 digits)", () => {
  assert.equal(totp(RFC, 59_000), "287082");
  assert.equal(totp(RFC, 1111111109_000), "081804");
  assert.equal(totp(RFC, 2000000000_000), "279037");
});

test("base32 round trip and verify window", () => {
  const s = newTotpSecret();
  assert.equal(base32Encode(base32Decode(s)), s);
  const now = 1_800_000_000_000;
  assert.ok(verifyTotp(s, totp(s, now), now));
  assert.ok(verifyTotp(s, totp(s, now - 30_000), now), "previous step ok");
  assert.ok(!verifyTotp(s, totp(s, now - 120_000), now), "old code rejected");
  assert.ok(!verifyTotp(s, "12345", now));
  assert.match(otpauthUri(s, "admin"), /^otpauth:\/\/totp\/Wick%20Betts%3Aadmin\?secret=/);
});
