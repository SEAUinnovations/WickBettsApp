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

test("orders alert with the full plan and always email; demo orders can be turned off", () => {
  const plan = {
    account: "GenesisFX live",
    live: true,
    symbol: "XAUUSD",
    side: "buy" as const,
    lots: 0.05,
    currency: "USD",
    entry: 2650,
    stopLoss: 2640,
    takeProfit: 2670,
    equity: 10_000,
    riskAmount: 50,
    strategy: { label: "S/R + FVG + RSI confluence", timeframe: "15m", reason: "Bullish FVG retest at support 2648, RSI 41 turning up" },
    levels: { support: [2641.5], resistance: [2662, 2675] },
    context: {
      bias: 0.42,
      confidence: 0.8,
      drivers: ["dollar falling", "yields down"],
      sizeNote: "context bias +0.42: full size",
      intermarket: { vix: 14.2, vixChange24hPct: -3.1, dollarIndex: 103.4, dollarChange24hPct: -0.4, yield10y: 4.12, yieldChange5dBps: -9 },
      relationships: [{ label: "Dollar ↔ gold", status: "holding" }],
      analyst: {
        at: Date.UTC(2026, 11, 7, 12),
        regime: "Risk-on trend",
        bias: 0.5,
        confidence: 0.7,
        rationale: "Holding above the 2645 shelf.",
        keyLevels: "2645, 2662, 2675",
        plan: { direction: "long" as const, entryLow: 2645, entryHigh: 2652, stop: 2638, target1: 2662, target2: 2675 },
      },
      nextEvent: { name: "US CPI", at: Date.UTC(2026, 11, 10, 13, 30) },
    },
  };
  const order = { kind: "order_placed", symbol: "XAUUSD", side: "buy", lots: 0.05, entryPrice: 2650, stopLoss: 2640, takeProfit: 2670, message: "BUY 0.05 XAUUSD", plan };
  const a = alertFor(order, live)!;
  assert.equal(a.level, "info");
  assert.equal(a.email, true);
  assert.match(a.title, /LIVE BUY 0\.05 XAUUSD/);
  assert.match(a.body, /target 2,670\.00 \(2\.0R\)/);
  const text = JSON.stringify(a.sections);
  for (const want of ["Target (take profit)", "2,670.00", "1R checkpoint", "2,660.00", "2.00 : 1", "50.00 USD", "Bullish (+0.42", "AI target 2", "2,675.00", "US CPI", "Dollar index"]) {
    assert.ok(text.includes(want), `missing ${want}`);
  }
  assert.ok(alertFor({ ...order, plan: { ...plan, live: false } }, demo));
  process.env.AUTOTRADE_ALERT_DEMO_ORDERS = "false";
  assert.equal(alertFor(order, demo), null);
  delete process.env.AUTOTRADE_ALERT_DEMO_ORDERS;
});

test("arming live trading warns; signals and risk blocks don't alert", () => {
  assert.equal(alertFor({ kind: "resume", message: "Bot turned on (LIVE, real money)" }, live)?.level, "warning");
  assert.equal(alertFor({ kind: "signal", message: "x" }, live), null);
  assert.equal(alertFor({ kind: "risk_block", message: "x" }, live), null);
  assert.equal(alertFor({ kind: "order_failed", symbol: "NAS100", side: "sell", message: "rejected" }, demo)?.level, "warning");
});

test("every closed trade emails, win or loss", () => {
  const acct = { id: "a", label: "Genesis", environment: "demo" as const };
  const win = alertFor({ accountId: "a", kind: "position_closed", symbol: "XAUUSD", message: "Closed long XAUUSD at ≈3800 (target): +2.00R, +40.00 USD" }, acct)!;
  assert.equal(win.email, true);
  assert.equal(win.title, "Demo closed XAUUSD");
  const loss = alertFor({ accountId: "a", kind: "position_closed", symbol: "NAS100", message: "Closed short NAS100 at ≈26600 (stop): -1.00R, -20.00 USD" }, acct)!;
  assert.equal(loss.title, "Demo closed NAS100 (loss)");
  const tdv = alertFor({ accountId: "a", kind: "position_closed", symbol: "MES", message: "MESZ6 closed (stop) ~7200.00, −$25.00 (estimated from the last price)" }, { ...acct, environment: "live" })!;
  assert.equal(tdv.title, "LIVE closed MES (loss)");
});
