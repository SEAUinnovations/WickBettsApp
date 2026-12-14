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
  assert.equal(accountTradesIn("demo", "live"), true, "a demo switched back on tests new lanes while live trades");
});

import { cryptoChecks, cryptoRecordRows, futuresChecks, maxDrawdownPct, withTrackRecord } from "./botModeRules.js";

test("drawdown from cumulative P&L", () => {
  assert.equal(maxDrawdownPct([100, -50, -100, 200], 1000), 15);
});

test("futures bubbles fill in as the demo record proves itself", () => {
  const now = Date.parse("2026-12-31T00:00:00Z");
  const start = Date.parse("2026-12-01T00:00:00Z");
  const good = Array.from({ length: 40 }, (_, i) => ({ pnl: i % 2 ? 60 : -30, closedAt: new Date(start + i * 12 * 3_600_000) }));
  const checks = futuresChecks(good, 10_000, 2, now);
  assert.ok(checks.every((c) => c.done), JSON.stringify(checks.filter((c) => !c.done)));
  const few = futuresChecks(good.slice(0, 10), 10_000, 0, now);
  assert.equal(few.find((c) => c.key === "trades")!.done, false);
  assert.equal(few.find((c) => c.key === "lanes")!.done, false);
  const r = withTrackRecord({ ready: true, reason: null }, few, "Demo");
  assert.equal(r.ready, false);
  assert.match(r.reason!, /closed trades/);
  assert.equal(withTrackRecord({ ready: true, reason: null }, checks, "Demo").ready, true);
});

test("crypto paper record", () => {
  const now = Date.parse("2026-12-31T00:00:00Z");
  const pos = Array.from({ length: 60 }, (_, i) => ({ entrySol: 0.1, solOut: i % 3 ? 0.08 : 0.2, closedAt: new Date(now - (60 - i) * 4 * 3_600_000) }));
  const c = cryptoChecks(pos, 10, now);
  assert.equal(c.find((x) => x.key === "trades")!.done, true);
  assert.equal(c.find((x) => x.key === "pf")!.done, true);
});

test("crypto record counts majors only (v5): old memecoin losses are left out", () => {
  const now = Date.parse("2026-12-31T00:00:00Z");
  const rows = [
    { strategy: "new_launch", entrySol: 1, solOut: 0.2, closedAt: new Date(now - 86_400_000) },
    { strategy: "trending", entrySol: 1, solOut: 0.5, closedAt: new Date(now - 86_400_000) },
    { strategy: "majors", entrySol: 0.5, solOut: 0.6, closedAt: new Date(now - 3_600_000) },
  ];
  const kept = cryptoRecordRows(rows);
  assert.deepEqual(kept.map((r) => r.strategy), ["majors"]);
  const c = cryptoChecks(kept, 10, now);
  assert.equal(c.find((x) => x.key === "trades")!.value, "1 / 50");
  assert.equal(c.find((x) => x.key === "net")!.done, true);
});

test("crypto record leaves out hand-opened test trades", () => {
  const at = new Date();
  const rows = [
    { strategy: "majors", entrySol: 0.05, solOut: 0.01, closedAt: at, meta: { test: true } },
    { strategy: "majors", entrySol: 0.5, solOut: 0.6, closedAt: at, meta: { v3: true } },
  ];
  assert.equal(cryptoRecordRows(rows).length, 1);
});
