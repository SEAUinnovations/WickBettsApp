import { test } from "node:test";
import assert from "node:assert/strict";
import { assessGoal, expectedUsdPerDay, maxAllowedMultiplier, shouldRequest, tradingDaysLeft, weekStartNY, windowEnd, tradingDaysUntil, pacedMultiplier } from "./goals.js";

const stats = (trades: number, avgR: number) => ({ trades, wins: 0, winRate: 0.5, avgR, profitFactor: 1.5, score: avgR, weight: trades, recentAvgR: null, recentTrades: 0, maxDrawdownR: 3, lastTradeAt: null });

test("week starts Monday (New York); Sunday evening belongs to the coming week", () => {
  assert.equal(weekStartNY(new Date("2026-12-07T17:00:00Z")), "2026-12-07"); // Mon noon NY
  assert.equal(weekStartNY(new Date("2026-12-11T21:00:00Z")), "2026-12-07"); // Fri 16:00
  assert.equal(weekStartNY(new Date("2026-12-13T23:30:00Z")), "2026-12-14"); // Sun 18:30
});

test("trading days left counts to Friday 17:00 New York", () => {
  assert.ok(Math.abs(tradingDaysLeft(new Date("2026-12-07T17:00:00Z")) - 4.5) < 0.01); // Mon noon
  assert.ok(Math.abs(tradingDaysLeft(new Date("2026-12-11T17:00:00Z")) - 5 / 24) < 0.01); // Fri noon → 5h
});

test("expected $/day from lane edge, haircut by half", () => {
  // 30 trades over 60 days at +0.4R, 1% of $10k risk → 0.5 trades/day × 0.4R × $100 = $20/day → $10 after haircut
  assert.equal(expectedUsdPerDay([{ stats: stats(30, 0.4), days: 60, riskPct: 1 }], 10_000), 10);
  assert.equal(expectedUsdPerDay([{ stats: null, days: 60, riskPct: 1 }], 10_000), 0);
});

test("boost cap: 2x, the hard cap, a third of the daily loss limit", () => {
  assert.equal(maxAllowedMultiplier(1, 6), 2);
  assert.equal(maxAllowedMultiplier(1, 3), 1); // 3% daily → 1% per trade max
  assert.equal(maxAllowedMultiplier(0.5, 3), 2);
});

const base = { now: new Date("2026-12-09T17:00:00Z"), targetUsd: 500, startEquity: 10_000, currentMultiplier: 1, baseRiskPct: 1, maxDailyLossPct: 6 };

test("met, on track, behind, and no edge", () => {
  assert.equal(assessGoal({ ...base, equity: 10_600, expectedUsdPerDay: 50 }).status, "met");
  assert.equal(assessGoal({ ...base, equity: 10_300, expectedUsdPerDay: 100 }).status, "on_track");
  const behind = assessGoal({ ...base, equity: 10_100, expectedUsdPerDay: 50 });
  assert.equal(behind.status, "behind");
  assert.ok(behind.recommendedMultiplier! > 1 && behind.recommendedMultiplier! <= 2);
  const none = assessGoal({ ...base, equity: 9_900, expectedUsdPerDay: -5 });
  assert.equal(none.status, "no_edge");
  assert.equal(none.recommendedMultiplier, null);
});

test("asks once, respects a recent denial, re-asks when the need grows", () => {
  const now = base.now;
  const a = assessGoal({ ...base, equity: 10_100, expectedUsdPerDay: 50 });
  assert.equal(shouldRequest(a, 1, { status: null, requestedAt: null, decidedAt: null, multiplier: null }, now), true);
  assert.equal(shouldRequest(a, 1, { status: "pending", requestedAt: now, decidedAt: null, multiplier: a.recommendedMultiplier }, now), false);
  assert.equal(shouldRequest(a, 1, { status: "denied", requestedAt: now, decidedAt: new Date(now.getTime() - 3_600_000), multiplier: 1.5 }, now), false);
  assert.equal(shouldRequest(a, a.recommendedMultiplier!, { status: "approved", requestedAt: now, decidedAt: now, multiplier: a.recommendedMultiplier }, now), false);
});

test("goal windows: deadlines and trading days left", () => {
  // Tuesday 2026-12-08 11:00 New York.
  const now = new Date("2026-12-08T16:00:00Z");
  assert.equal(windowEnd(now, "week").toISOString(), "2026-12-11T22:00:00.000Z"); // Fri 17:00 ET
  assert.equal(windowEnd(now, "2weeks").toISOString(), "2026-12-18T22:00:00.000Z");
  assert.equal(windowEnd(now, "month").toISOString(), "2026-12-31T22:00:00.000Z"); // Thu Dec 31
  const d = tradingDaysUntil(now, windowEnd(now, "week"));
  assert.ok(d > 3.2 && d < 3.3, String(d)); // Tue 13h + Wed + Thu + Fri until 17:00
  assert.ok(Math.abs(tradingDaysUntil(now, windowEnd(now, "2weeks")) - (d + 113 / 24)) < 0.05);
});

test("agents pace size inside the window, within what you allowed", () => {
  const base = { at: 0, targetUsd: 1000, progressUsd: 100, remainingUsd: 900, daysLeft: 2, expectedUsdPerDay: 200, projectedUsd: 500, maxMultiplier: 2, note: "" };
  assert.equal(pacedMultiplier({ ...base, status: "behind", recommendedMultiplier: 1.8 }, 1, 1.5), 1.5);
  assert.equal(pacedMultiplier({ ...base, status: "behind", recommendedMultiplier: 1.8 }, 1, 1), 1, "Ask me: no auto change");
  assert.equal(pacedMultiplier({ ...base, status: "on_track", projectedUsd: 1500, recommendedMultiplier: null }, 1.5, 1.5), 1.25);
  assert.equal(pacedMultiplier({ ...base, status: "met", recommendedMultiplier: null }, 1.5, 1.5), 0.5);
});
