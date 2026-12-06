import { test } from "node:test";
import assert from "node:assert/strict";
import { atr, closedBars, ema, evaluateEmaCross, timeframeMs, type Bar, type EmaCrossParams } from "./strategy.js";

const TF = 15 * 60_000;

function barsFrom(closes: number[]): Bar[] {
  return closes.map((c, i) => ({ t: i * TF, o: c, h: c + 0.0005, l: c - 0.0005, c }));
}

const params: EmaCrossParams = {
  fastPeriod: 3,
  slowPeriod: 6,
  trendPeriod: 0,
  atrPeriod: 3,
  stopAtrMultiple: 1.5,
  rewardRiskRatio: 2,
  direction: "both",
};

test("ema seeds with SMA then smooths", () => {
  const out = ema([1, 2, 3, 4], 3);
  assert.ok(Number.isNaN(out[1]));
  assert.equal(out[2], 2);
  assert.equal(out[3], 3); // 4×0.5 + 2×0.5
});

test("atr is positive once it has enough bars", () => {
  const a = atr(barsFrom([1, 1.001, 1.002, 1.003, 1.004]), 3);
  assert.ok(Number.isNaN(a[2]));
  assert.ok(a[3] > 0 && a[4] > 0);
});

test("timeframe parsing", () => {
  assert.equal(timeframeMs("15m"), 15 * 60_000);
  assert.equal(timeframeMs("4H"), 4 * 3_600_000);
  assert.equal(timeframeMs("1D"), 86_400_000);
  assert.equal(timeframeMs("15x"), null);
});

test("closedBars drops the bar still forming", () => {
  const bars = barsFrom([1, 2, 3]);
  assert.equal(closedBars(bars, TF, 3 * TF - 1).length, 2);
  assert.equal(closedBars(bars, TF, 3 * TF).length, 3);
});

test("buy signal on the bar where fast crosses above slow", () => {
  const down = Array.from({ length: 12 }, (_, i) => 1.1 - i * 0.001);
  const closes = [...down, 1.095, 1.1]; // sharp turn up
  // find the exact crossing bar and feed history up to it
  let idea = null;
  for (let n = 8; n <= closes.length; n++) {
    idea = evaluateEmaCross(barsFrom(closes.slice(0, n)), params);
    if (idea) break;
  }
  assert.ok(idea, "expected a signal");
  assert.equal(idea!.side, "buy");
  assert.ok(idea!.stopDistance > 0);
});

test("no repeat signal on the bar after a cross", () => {
  const closes = [...Array.from({ length: 12 }, (_, i) => 1.1 - i * 0.001), 1.095, 1.1, 1.105, 1.11];
  const signals = [];
  for (let n = 8; n <= closes.length; n++) {
    if (evaluateEmaCross(barsFrom(closes.slice(0, n)), params)) signals.push(n);
  }
  assert.equal(signals.length, 1);
});

test("sell signal mirrors buy, and direction filter blocks it", () => {
  const up = Array.from({ length: 12 }, (_, i) => 1.1 + i * 0.001);
  const closes = [...up, 1.105, 1.1];
  let idea = null;
  for (let n = 8; n <= closes.length; n++) {
    idea = evaluateEmaCross(barsFrom(closes.slice(0, n)), params);
    if (idea) break;
  }
  assert.equal(idea?.side, "sell");
  let blocked = null;
  for (let n = 8; n <= closes.length; n++) {
    blocked = evaluateEmaCross(barsFrom(closes.slice(0, n)), { ...params, direction: "long" });
    if (blocked) break;
  }
  assert.equal(blocked, null);
});

test("trend filter blocks a buy below the trend EMA", () => {
  // long downtrend, small bounce: fast crosses slow (it fires with the filter off)
  // but price is still under EMA(20), so the filter must block it
  const closes = [...Array.from({ length: 30 }, (_, i) => 1.2 - i * 0.003), 1.118, 1.126, 1.134];
  const fires = (trendPeriod: number) => {
    for (let n = 22; n <= closes.length; n++) {
      if (evaluateEmaCross(barsFrom(closes.slice(0, n)), { ...params, trendPeriod })) return true;
    }
    return false;
  };
  assert.equal(fires(0), true, "sanity: the bounce does cross without the filter");
  assert.equal(fires(20), false);
});

test("returns null without enough history or with bad periods", () => {
  assert.equal(evaluateEmaCross(barsFrom([1, 2, 3]), params), null);
  assert.equal(evaluateEmaCross(barsFrom(Array(50).fill(1)), { ...params, fastPeriod: 6, slowPeriod: 3 }), null);
});
