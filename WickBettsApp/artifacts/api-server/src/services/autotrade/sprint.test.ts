import { test } from "node:test";
import assert from "node:assert/strict";
import { nyDayStart, sprintDayBlock, sprintLaneQualifies, sprintOn, sprintStep } from "./sprint.js";

test("demo only, and only when switched on", () => {
  assert.equal(sprintOn({ on: true }, "demo"), true);
  assert.equal(sprintOn({ on: true }, "live"), false);
  assert.equal(sprintOn({}, "demo"), false);
});

test("steps down as the balance grows and graduates at 5x", () => {
  assert.deepEqual([sprintStep(100, 100).riskPct, sprintStep(100, 100).tradesPerDay, sprintStep(100, 100).winsPerDay], [25, 2, 1]);
  assert.equal(sprintStep(240, 100).riskPct, 25);
  const mid = sprintStep(260, 100);
  assert.deepEqual([mid.riskPct, mid.tradesPerDay, mid.winsPerDay, mid.graduate], [15, 3, 2, false]);
  const done = sprintStep(510, 100);
  assert.equal(done.graduate, true);
  assert.match(done.note, /graduated/);
  // Below the start it keeps sprinting at 25%.
  assert.equal(sprintStep(60, 100).riskPct, 25);
});

test("day limits: one win, two losses, trades per day, one open", () => {
  assert.equal(sprintDayBlock({ entriesToday: 0, winsToday: 0, lossesToday: 0, open: 0 }), null);
  assert.match(sprintDayBlock({ entriesToday: 1, winsToday: 1, lossesToday: 0, open: 0 })!, /after 1 win/);
  assert.match(sprintDayBlock({ entriesToday: 2, winsToday: 0, lossesToday: 2, open: 0 })!, /2 losses/);
  assert.match(sprintDayBlock({ entriesToday: 2, winsToday: 0, lossesToday: 1, open: 0 })!, /max 2/);
  assert.equal(sprintDayBlock({ entriesToday: 2, winsToday: 1, lossesToday: 1, open: 0, maxTrades: 3, maxWins: 2 }), null);
  assert.match(sprintDayBlock({ entriesToday: 1, winsToday: 0, lossesToday: 0, open: 1 })!, /one trade at a time/);
});

test("setups: any playbook with an edge at 2R or better", () => {
  const ok = { trades: 25, avgR: 0.1, profitFactor: 1.2 };
  assert.equal(sprintLaneQualifies("sma_entry_5m", "learning", ok, 2).ok, true);
  assert.equal(sprintLaneQualifies("pullback_15m", "active", ok, 2).ok, true);
  assert.equal(sprintLaneQualifies("reversal_5m", "active", ok, 3).ok, true);
  assert.equal(sprintLaneQualifies("scalp_5m", "active", ok, 1.2).ok, false);
  assert.equal(sprintLaneQualifies(null, "active", ok, 2).ok, false);
  assert.equal(sprintLaneQualifies("sma_entry_5m", "active", ok, 1.5).ok, false);
  assert.equal(sprintLaneQualifies("sma_entry_5m", "benched", ok, 2).ok, false);
  assert.equal(sprintLaneQualifies("sma_entry_5m", "active", { ...ok, avgR: -0.1 }, 2).ok, false);
});

test("New York day start", () => {
  const now = new Date("2026-12-17T14:30:00Z"); // 09:30 New York
  assert.equal(nyDayStart(now, 9 * 60 + 30).toISOString(), "2026-12-17T05:00:00.000Z");
});
