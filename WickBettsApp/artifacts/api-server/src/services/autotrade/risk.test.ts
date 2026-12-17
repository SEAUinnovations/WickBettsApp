import { test } from "node:test";
import assert from "node:assert/strict";
import {
  accountRiskPct,
  riskSimulation,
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
  // No daily trade-count cap: many trades in a day is fine.
  assert.ok(!blocked({ tradesToday: 300 }));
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
  assert.ok(validateRules({ ...rules, riskPerTradePct: 12 }).length > 0); // over the 10% hard cap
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

test("money risk converts to % at current equity and is capped", () => {
  assert.equal(accountRiskPct(1, null, 10_000), 1);
  assert.equal(accountRiskPct(1, 150, 10_000), 1.5);
  assert.equal(accountRiskPct(1, 1_000, 5_000), 10); // 20% asked, capped at 10%
  assert.equal(accountRiskPct(2, 100, null), 2); // no equity yet → %
});

test("risk simulation: gold, $10k, 1% risk, $5 stop, 2R", () => {
  const sim = riskSimulation({
    price: 2650, atr: 4, stopDistance: 5, equity: 10_000, riskPerTradePct: 1, rewardRisk: 2, winRatePct: 50,
    contractSize: 100, maxLotsPerOrder: 100, minLot: 0.01, lotStep: 0.01,
  });
  assert.ok(sim.ok);
  assert.equal(sim.lots, 0.2); // $100 / ($5 × 100)
  assert.equal(Math.round(sim.riskAmount), 100);
  assert.equal(Math.round(sim.rewardAmount), 200);
  assert.deepEqual(sim.long, { entry: 2650, stop: 2645, target: 2660 });
  assert.deepEqual(sim.short, { entry: 2650, stop: 2655, target: 2640 });
  assert.equal(Math.round(sim.moneyPerPoint), 20);
  assert.equal(Math.round(sim.moneyPerAtr), 80);
  assert.equal(sim.stopInAtr, 1.25);
  assert.equal(Math.round(sim.breakevenWinRatePct * 10) / 10, 33.3);
  assert.equal(Math.round(sim.example.net), 1000); // 10×200 − 10×100
  assert.equal(Math.round(sim.fiveLossStreak.pct), 5);
});

test("crypto can open on the weekend; everything else can't", () => {
  const saturday = new Date(Date.UTC(2026, 11, 12, 12));
  const r = { riskPerTradePct: 1, maxDailyLossPct: 3, maxOpenPositions: 2, maxTradesPerDay: 5, maxLotsPerOrder: 1, sessionStartUtc: "00:00", sessionEndUtc: "00:00" };
  const a = { equity: 10_000, dayStartEquity: 10_000, openPositions: 0, openPositionsOnSymbol: 0, tradesToday: 0, halted: false };
  assert.equal(checkEntry(r, a, saturday).ok, false);
  assert.equal(checkEntry(r, a, saturday, { trades247: true }).ok, true);
});

test("small account: the minimum lot is taken when it risks at most the allowed share of cash", async () => {
  const { sizePosition } = await import("./risk.js");
  // $150.97 at 2% = $3.02 budget; gold 0.01 lot with a $4 stop risks $4 (2.6% of cash).
  const base = { equity: 150.97, riskPerTradePct: 2, stopDistance: 4, contractSize: 100, maxLotsPerOrder: 5, minLot: 0.01, lotStep: 0.01 };
  assert.equal(sizePosition(base).ok, false);
  const r = sizePosition({ ...base, minLotMaxRiskOfEquity: 0.06 });
  assert.ok(r.ok && r.lots === 0.01 && Math.abs(r.riskAmount - 4) < 1e-9 && /small account/.test(r.note ?? ""));
  // A $20 stop (0.01 lot risks $20, 13% of cash) is still skipped.
  assert.equal(sizePosition({ ...base, stopDistance: 20, minLotMaxRiskOfEquity: 0.06 }).ok, false);
});
