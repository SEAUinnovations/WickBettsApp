import { test } from "node:test";
import assert from "node:assert/strict";
import { TRAINING, isBotMarket, strategyFamily, trainingOf } from "./training.js";

test("demo training: ready after 20 trades with PF 1.2 and a profit", () => {
  assert.match(trainingOf([]).next, /20 more demo trades/);
  const losing = Array.from({ length: 20 }, (_, i) => (i % 2 ? 10 : -12));
  assert.equal(trainingOf(losing).ready, false);
  assert.match(trainingOf(losing).next, /profit factor/);
  const winning = Array.from({ length: 20 }, (_, i) => (i % 2 ? 20 : -10));
  const t = trainingOf(winning);
  assert.equal(t.ready, true);
  assert.equal(t.closed, TRAINING.minTrades);
  assert.equal(t.profitFactor, 2);
  assert.equal(trainingOf(Array.from({ length: 19 }, () => 5)).ready, false);
});

test("bots and strategy names", () => {
  assert.equal(isBotMarket("futures"), true);
  assert.equal(isBotMarket("forex"), false);
  assert.match(strategyFamily("sma100_bounce_4h").name, /100 SMA/);
  assert.match(strategyFamily("session_retest_15m").name, /Session/);
  assert.match(strategyFamily("candles_1h").name, /Candles/);
});
