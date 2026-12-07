import { test } from "node:test";
import assert from "node:assert/strict";
import { accountTradesIn, liveReadiness } from "./botModeRules.js";

test("live readiness per side", () => {
  const none = liveReadiness({ futuresAllowLive: false, liveAccounts: 0, cryptoAllowLive: false, walletConnected: false });
  assert.equal(none.anyReady, false);
  assert.match(none.futures.reason!, /no live/);
  const fx = liveReadiness({ futuresAllowLive: true, liveAccounts: 1, cryptoAllowLive: true, walletConnected: false });
  assert.deepEqual(fx.futures, { ready: true, reason: null });
  assert.match(fx.crypto.reason!, /wallet/);
  assert.equal(fx.anyReady, true);
  assert.match(liveReadiness({ futuresAllowLive: false, liveAccounts: 2, cryptoAllowLive: false, walletConnected: true }).crypto.reason!, /CRYPTO_ALLOW_LIVE/);
});

test("demo mode trades demo accounts only; live mode live only", () => {
  assert.equal(accountTradesIn("demo", "demo"), true);
  assert.equal(accountTradesIn("live", "demo"), false);
  assert.equal(accountTradesIn("live", "live"), true);
  assert.equal(accountTradesIn("demo", "live"), false);
});
