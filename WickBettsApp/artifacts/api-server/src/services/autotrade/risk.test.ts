import { test } from "node:test";
import assert from "node:assert/strict";
import {
  bracketPrices,
  checkEntry,
  dailyLossBreached,
  fxWeekOpen,
  inSession,
  riskPreview,
  sizePosition,
  validateRules,
  type AccountSnapshot,
  type RiskRules,
} from "./risk.js";

const rules: RiskRules = {
  riskPerTradePct: 1,
  maxDailyLossPct: 3,
  maxOpenPositions: 2,
  maxTradesPerDay: 3,
  maxLotsPerOrder: 0.5,
  sessionStartUtc: "07:00",
  sessionEndUtc: "20:00",
};
const acct: AccountSnapshot = {
  equity: 10_000,
  dayStartEquity: 10_000,
  openPositions: 0,
  openPositionsOnSymbol: 0,
  tradesToday: 0,
  halted: false,
};
// Wednesday 2026-12-09 12:00 UTC
const midweek = new Date("2026-12-09T12:00:00Z");

test("sizes 1% risk on a 20-pip EURUSD stop to 0.5 lots", () => {
  // 10,000 × 1% = 100 risk; 0.0020 × 100,000 = 200 per lot → 0.5 lots
  const s = sizePosition({ equity: 10_000, riskPerTradePct: 1, stopDistance: 0.002, contractSize: 100_000, maxLotsPerOrder: 5 });
  assert.deepEqual(s, { ok: true, lots: 0.5, riskAmount: 100 });
});

test("rounds lots down, never up", () => {
  // 100 / (0.0030 × 100k = 300) = 0.3333 → 0.33
  const s = sizePosition({ equity: 10_000, riskPerTradePct: 1, stopDistance: 0.003, contractSize: 100_000, maxLotsPerOrder: 5 });
  assert.ok(s.ok);
  assert.equal(s.lots, 0.33);
  assert.ok(s.riskAmount <= 100);
});

test("caps lots at maxLotsPerOrder", () => {
  const s = sizePosition({ equity: 1_000_000, riskPerTradePct: 1, stopDistance: 0.001, contractSize: 100_000, maxLotsPerOrder: 0.5 });
  assert.ok(s.ok);
  assert.equal(s.lots, 0.5);
});

test("skips the trade when even the minimum lot is over budget ($100 account)", () => {
  // $100 × 1% = $1; 0.01 lot × 0.0020 × 100k = $2 → too big
  const s = sizePosition({ equity: 100, riskPerTradePct: 1, stopDistance: 0.002, contractSize: 100_000, maxLotsPerOrder: 1 });
  assert.equal(s.ok, false);
});

test("rejects zero or negative stop distance", () => {
  assert.equal(sizePosition({ equity: 1000, riskPerTradePct: 1, stopDistance: 0, contractSize: 100_000, maxLotsPerOrder: 1 }).ok, false);
});

test("bracket prices for buy and sell", () => {
  const b = bracketPrices("buy", 1.1, 0.002, 2);
  assert.ok(Math.abs(b.stopLoss - 1.098) < 1e-12);
  assert.ok(Math.abs(b.takeProfit - 1.104) < 1e-12);
  const s = bracketPrices("sell", 1.1, 0.002, 2);
  assert.ok(Math.abs(s.stopLoss - 1.102) < 1e-12);
  assert.ok(Math.abs(s.takeProfit - 1.096) < 1e-12);
});

test("daily loss limit trips at exactly the limit", () => {
  assert.equal(dailyLossBreached(rules, 9_701, 10_000), false);
  assert.equal(dailyLossBreached(rules, 9_700, 10_000), true);
});

test("checkEntry allows a clean midweek entry", () => {
  assert.deepEqual(checkEntry(rules, acct, midweek), { ok: true });
});

test("checkEntry blocks each rule", () => {
  const blocked = (a: Partial<AccountSnapshot>, now = midweek) => !checkEntry(rules, { ...acct, ...a }, now).ok;
  assert.ok(blocked({ halted: true }));
  assert.ok(blocked({ equity: 9_650 }));
  assert.ok(blocked({ openPositionsOnSymbol: 1 }));
  assert.ok(blocked({ openPositions: 2 }));
  assert.ok(blocked({ tradesToday: 3 }));
  assert.ok(blocked({ equity: 0 }));
  assert.ok(blocked({}, new Date("2026-12-09T21:00:00Z"))); // outside session
  assert.ok(blocked({}, new Date("2026-12-12T12:00:00Z"))); // Saturday
});

test("session windows, including overnight", () => {
  assert.equal(inSession(new Date("2026-12-09T06:59:00Z"), "07:00", "20:00"), false);
  assert.equal(inSession(new Date("2026-12-09T07:00:00Z"), "07:00", "20:00"), true);
  assert.equal(inSession(new Date("2026-12-09T20:00:00Z"), "07:00", "20:00"), false);
  assert.equal(inSession(new Date("2026-12-09T23:00:00Z"), "22:00", "06:00"), true);
  assert.equal(inSession(new Date("2026-12-09T12:00:00Z"), "22:00", "06:00"), false);
});

test("FX week: closed Saturday and early Sunday, open midweek", () => {
  assert.equal(fxWeekOpen(new Date("2026-12-12T12:00:00Z")), false); // Sat
  assert.equal(fxWeekOpen(new Date("2026-12-13T22:30:00Z")), false); // Sun open, settling
  assert.equal(fxWeekOpen(new Date("2026-12-13T23:30:00Z")), true);
  assert.equal(fxWeekOpen(new Date("2026-12-11T21:00:00Z")), false); // Fri close
  assert.equal(fxWeekOpen(midweek), true);
});

test("validateRules rejects out-of-range settings", () => {
  assert.deepEqual(validateRules(rules), []);
  assert.ok(validateRules({ ...rules, riskPerTradePct: 10 }).length > 0);
  assert.ok(validateRules({ ...rules, maxOpenPositions: 1.5 }).length > 0);
  assert.ok(validateRules({ ...rules, sessionStartUtc: "7am" }).length > 0);
});

test("risk preview: gold, 1% of 10k, $15 stop", () => {
  const p = riskPreview({
    equity: 10_000, riskPerTradePct: 1, stopDistance: 15, contractSize: 100, maxLotsPerOrder: 5,
    price: 2650, spread: 0.3, rewardRisk: 2,
  });
  // $100 / (15 × 100) = 0.0667 → 0.06 lots, risking $90
  assert.equal(p.lots, 0.06);
  assert.ok(Math.abs(p.riskAmount - 90) < 1e-9);
  assert.ok(Math.abs(p.targetAmount - 180) < 1e-9);
  assert.ok(Math.abs(p.stopPct - (15 / 2650) * 100) < 1e-9);
  assert.equal(p.valuePerPointPerLot, 100);
  assert.ok(Math.abs(p.spreadCost - 1.8) < 1e-9);
});

test("risk preview: GBPJPY converts yen to dollars", () => {
  const p = riskPreview({
    equity: 10_000, riskPerTradePct: 1, stopDistance: 0.3, contractSize: 100_000, quoteToAccount: 1 / 150,
    maxLotsPerOrder: 5, price: 195, spread: 0.03, rewardRisk: 2,
  });
  // 0.30 × 100k = ¥30,000/lot = $200/lot → $100 budget → 0.5 lots
  assert.equal(p.lots, 0.5);
  assert.ok(Math.abs(p.riskAmount - 100) < 1e-9);
});

test("risk preview explains when the minimum lot is too big", () => {
  const p = riskPreview({ equity: 100, riskPerTradePct: 1, stopDistance: 15, contractSize: 100, maxLotsPerOrder: 5, price: 2650, spread: 0.3, rewardRisk: 2 });
  assert.equal(p.ok, false);
  assert.match(p.reason!, /Minimum/);
  assert.ok(p.rawLots < 0.01);
});
