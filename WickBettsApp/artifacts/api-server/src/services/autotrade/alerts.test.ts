import { test } from "node:test";
import assert from "node:assert/strict";
import { alertFor } from "./alerts.js";

const live = { id: "a1", label: "GenesisFX live", environment: "live" };
const demo = { id: "a2", label: "GenesisFX demo", environment: "demo" };

test("daily loss halt is critical; admin stop is info", () => {
  assert.equal(alertFor({ kind: "halt", message: "Daily loss limit hit: down 3.10% (limit 3%)" }, demo)?.level, "critical");
  assert.equal(alertFor({ kind: "halt", message: "Stopped and flattened by admin" }, demo)?.level, "info");
});

test("close-all failure is critical; other errors warn", () => {
  assert.equal(alertFor({ kind: "error", message: "Close-all FAILED, check the account in TradeLocker now: 500" }, live)?.level, "critical");
  assert.equal(alertFor({ kind: "error", message: "TradeLocker GET /state failed (502)" }, live)?.level, "warning");
});

test("live orders alert; demo orders only when opted in", () => {
  const order = { kind: "order_placed", symbol: "XAUUSD", side: "buy", lots: 0.05, entryPrice: 2650, stopLoss: 2640, takeProfit: 2670, message: "BUY 0.05 XAUUSD" };
  const a = alertFor(order, live)!;
  assert.equal(a.level, "info");
  assert.match(a.title, /LIVE BUY 0\.05 XAUUSD/);
  assert.equal(alertFor(order, demo), null);
  process.env.AUTOTRADE_ALERT_DEMO_ORDERS = "true";
  assert.ok(alertFor(order, demo));
  delete process.env.AUTOTRADE_ALERT_DEMO_ORDERS;
});

test("arming live trading warns; signals and risk blocks don't alert", () => {
  assert.equal(alertFor({ kind: "resume", message: "Bot turned on (LIVE, real money)" }, live)?.level, "warning");
  assert.equal(alertFor({ kind: "signal", message: "x" }, live), null);
  assert.equal(alertFor({ kind: "risk_block", message: "x" }, live), null);
  assert.equal(alertFor({ kind: "order_failed", symbol: "NAS100", side: "sell", message: "rejected" }, demo)?.level, "warning");
});
