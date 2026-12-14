import { test } from "node:test";
import assert from "node:assert/strict";
import { inRollover, normalSpread, recordSpread, resetSpreads, wideSpreadCheck } from "./spreadWatch.js";

const t0 = Date.parse("2026-12-14T15:00:00Z");

test("normal spread needs 10 samples, then is the median", () => {
  resetSpreads();
  for (let i = 0; i < 9; i++) recordSpread("a:SOL", 0.1, t0 + i);
  assert.equal(normalSpread("a:SOL", t0 + 100), null);
  recordSpread("a:SOL", 0.5, t0 + 10);
  assert.equal(normalSpread("a:SOL", t0 + 100), 0.1);
});

test("blocks a spread over 2x normal, allows normal ones", () => {
  resetSpreads();
  for (let i = 0; i < 20; i++) recordSpread("a:SOL", 0.12, t0 + i);
  const now = new Date(t0 + 1000);
  assert.equal(wideSpreadCheck({ key: "a:SOL", symbol: "SOLUSD", spread: 0.4, crypto: true, now }).ok, false);
  assert.equal(wideSpreadCheck({ key: "a:SOL", symbol: "SOLUSD", spread: 0.2, crypto: true, now }).ok, true);
});

test("no history yet: not blocked by this rule", () => {
  resetSpreads();
  assert.equal(wideSpreadCheck({ key: "b:XAU", symbol: "XAUUSD", spread: 5, crypto: false, now: new Date(t0) }).ok, true);
});

test("rollover window blocks non-crypto only", () => {
  const roll = new Date("2026-12-14T22:00:00Z");
  assert.equal(inRollover(roll), true);
  assert.equal(inRollover(new Date("2026-12-14T22:25:00Z")), false);
  assert.equal(wideSpreadCheck({ key: "c:GBPJPY", symbol: "GBPJPY", spread: 0.02, crypto: false, now: roll }).ok, false);
  assert.equal(wideSpreadCheck({ key: "c:BTC", symbol: "BTCUSD", spread: 5, crypto: true, now: roll }).ok, true);
});

test("old samples drop out after 24h", () => {
  resetSpreads();
  for (let i = 0; i < 20; i++) recordSpread("d:X", 1, t0);
  assert.equal(normalSpread("d:X", t0 + 25 * 3_600_000), null);
});
