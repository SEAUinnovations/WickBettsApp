import { test } from "node:test";
import assert from "node:assert/strict";
import { decryptSecret, encryptSecret, encryptionKeySource, hasEncryptionKey } from "./secretBox.js";

test("falls back to a key derived from CLERK_SECRET_KEY, and old secrets survive adding an explicit key", () => {
  const saved = { a: process.env.AUTOTRADE_ENCRYPTION_KEY, c: process.env.CLERK_SECRET_KEY };
  try {
    delete process.env.AUTOTRADE_ENCRYPTION_KEY;
    delete process.env.CLERK_SECRET_KEY;
    assert.equal(hasEncryptionKey(), false);
    assert.throws(() => encryptSecret("x"));

    process.env.CLERK_SECRET_KEY = "sk_test_0123456789abcdefghijklmnop";
    assert.equal(encryptionKeySource(), "derived");
    const derived = encryptSecret("hunter2");
    assert.match(derived, /^v1d:/);
    assert.equal(decryptSecret(derived), "hunter2");

    process.env.AUTOTRADE_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");
    assert.equal(encryptionKeySource(), "explicit");
    const explicit = encryptSecret("pa55");
    assert.match(explicit, /^v1:/);
    assert.equal(decryptSecret(explicit), "pa55");
    assert.equal(decryptSecret(derived), "hunter2");

    process.env.CLERK_SECRET_KEY = "sk_test_a_different_secret_value_xx";
    assert.throws(() => decryptSecret(derived));
  } finally {
    if (saved.a === undefined) delete process.env.AUTOTRADE_ENCRYPTION_KEY;
    else process.env.AUTOTRADE_ENCRYPTION_KEY = saved.a;
    if (saved.c === undefined) delete process.env.CLERK_SECRET_KEY;
    else process.env.CLERK_SECRET_KEY = saved.c;
  }
});
