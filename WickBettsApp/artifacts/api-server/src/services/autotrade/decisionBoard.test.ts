import { test } from "node:test";
import assert from "node:assert/strict";
import { _resetBoard, blockedBy, boardFor, noteChart, noteEvent, noteScan, readChart } from "./decisionBoard.js";

const bars = (dir: 1 | -1) => Array.from({ length: 120 }, (_, i) => {
  const c = 100 + dir * i * 0.2 + Math.sin(i / 3) * 0.1;
  return { t: i * 300_000, o: c - dir * 0.05, h: c + 0.2, l: c - 0.2, c };
});

test("chart read: trend from EMA20/50, a level, no candle on a smooth climb", () => {
  assert.equal(readChart(bars(1))!.trend, "up");
  assert.equal(readChart(bars(-1))!.trend, "down");
  assert.ok(readChart(bars(1))!.level);
  assert.equal(readChart(bars(1).slice(0, 30)), null);
});

test("lane steps: scan → setup → blocked (with what blocked it) → placed; a scan doesn't hide a fresh block", () => {
  _resetBoard();
  noteScan("L", 1000, "scanning");
  assert.equal(boardFor("A", [{ id: "L", symbol: "NAS100" }]).decisions.L!.step, "scan");
  noteEvent({ strategyId: "L", kind: "signal", side: "buy", message: "Hammer at 1M POC" }, 2000);
  assert.equal(boardFor("A", [{ id: "L", symbol: "NAS100" }]).decisions.L!.step, "setup");
  noteEvent({ strategyId: "L", kind: "risk_block", message: "1H trend: lower highs under the 20 EMA" }, 3000);
  const d = boardFor("A", [{ id: "L", symbol: "NAS100" }]).decisions.L!;
  assert.equal(d.step, "blocked");
  assert.equal(d.blockedBy, "trend");
  assert.equal(d.side, "buy");
  noteScan("L", 4000, "scanning");
  assert.equal(boardFor("A", [{ id: "L", symbol: "NAS100" }]).decisions.L!.step, "blocked");
  noteEvent({ strategyId: "L", kind: "suggestion", message: "Waiting for your approval (LIVE): 30% win-rate lane" }, 5000);
  assert.equal(boardFor("A", [{ id: "L", symbol: "NAS100" }]).decisions.L!.step, "asking");
  noteEvent({ strategyId: "L", kind: "order_placed", side: "buy", message: "Bought 0.05" }, 6000);
  assert.equal(boardFor("A", [{ id: "L", symbol: "NAS100" }]).decisions.L!.step, "placed");
  assert.equal(blockedBy("Spread 3x normal"), "spread");
});

test("chart reads are kept per account, market and timeframe", () => {
  _resetBoard();
  noteChart("A", "NAS100", "5m", bars(1), 1);
  const b = boardFor("A", [{ id: "L", symbol: "NAS100" }]);
  assert.equal(b.reads.NAS100!["5m"]!.trend, "up");
  assert.deepEqual(boardFor("B", [{ id: "L", symbol: "NAS100" }]).reads.NAS100, {});
});
