import { test } from "node:test";
import assert from "node:assert/strict";
import { SMALL_ACCOUNT, SMALL_TRAIL, blockKey, inDrought, smallActive, smallLaneQualifies, smallLots, smallSettingsOf, topBlocks } from "./smallAccount.js";
import { trailStop } from "./trailing.js";

test("auto mode is on under $1,000 of cash; on/off force it", () => {
  assert.equal(smallActive(undefined, 150), true);
  assert.equal(smallActive({ mode: "auto" }, 999), true);
  assert.equal(smallActive({}, 1000), false);
  assert.equal(smallActive({ mode: "off" }, 100), false);
  assert.equal(smallActive({ mode: "on" }, 50_000), true);
  assert.equal(smallActive({}, null), false);
  assert.deepEqual(smallSettingsOf({ mode: "bad", maxLots: -1 }), { mode: "auto", maxLots: null });
});

test("lanes: an edge in the backtest and no losing record; learning lanes only in a drought", () => {
  const good = { trades: 30, avgR: 0.1, profitFactor: 1.3 };
  assert.equal(smallLaneQualifies("probation", good).ok, true);
  assert.equal(smallLaneQualifies("learning", good).ok, false);
  assert.equal(smallLaneQualifies("learning", good, true).ok, true);
  assert.equal(smallLaneQualifies("benched", good, true).ok, false);
  assert.equal(smallLaneQualifies("active", { ...good, trades: 10 }).ok, false);
  assert.equal(smallLaneQualifies("active", { ...good, avgR: -0.01 }).ok, false);
  assert.equal(smallLaneQualifies("active", { ...good, profitFactor: 1.05 }).ok, false);
  assert.equal(smallLaneQualifies("active", { ...good, record: { n: 9, avgR: -0.2 } }).ok, false);
  assert.equal(smallLaneQualifies("active", { ...good, record: { n: 5, avgR: -0.2 } }).ok, true);
});

test("size: the minimum lot unless it risks over 5% of cash; your cap fits the budget", () => {
  // $100 cash, $3 a 0.01 lot at the stop (riskPerLot 300 per 1.00 lot).
  const r = smallLots({ minLot: 0.01, lotStep: 0.01, maxLots: null, riskPerLot: 300, cash: 100 });
  assert.ok(r.ok && r.lots === 0.01 && Math.abs(r.riskAmount - 3) < 1e-9);
  const big = smallLots({ minLot: 0.01, lotStep: 0.01, maxLots: null, riskPerLot: 600, cash: 100 });
  assert.ok(!big.ok && /over 5% of cash/.test(big.reason));
  // Cap 0.05, but $5 budget / $1 per 0.01 → 0.05 fits; at $2 per 0.01 only 0.02.
  const capped = smallLots({ minLot: 0.01, lotStep: 0.01, maxLots: 0.05, riskPerLot: 200, cash: 100 });
  assert.ok(capped.ok && capped.lots === 0.02);
  assert.equal(SMALL_ACCOUNT.maxRiskOfCash, 0.05);
});

test("drought: no bot entry since the previous session opened", () => {
  assert.equal(inDrought(null, 1000), true);
  assert.equal(inDrought(999, 1000), true);
  assert.equal(inDrought(1500, 1000), false);
});

test("small trail: break-even at +0.4R, 0.6R behind the best price, tighter than the normal trail", () => {
  // Long from 100, risk 2, target 8 (4R; the normal break-even arms at +0.8R). Best 100.9 (+0.45R):
  // normal trail → 98.9; small → break-even 100.1.
  assert.equal(trailStop("buy", 100, 2, 100.9, 98, 8), 98.9);
  assert.equal(trailStop("buy", 100, 2, 100.9, 98, 8, SMALL_TRAIL), 100.1);
  // +1R: at least entry + 0.2R.
  assert.equal(trailStop("buy", 100, 2, 102, 100.1, 4, SMALL_TRAIL), 100.8);
  // +2R: 0.4R behind the best.
  assert.equal(trailStop("buy", 100, 2, 104, 100.8, 4, SMALL_TRAIL), 103.2);
  // Shorts mirror.
  assert.equal(trailStop("sell", 100, 2, 99.1, 102, 4, SMALL_TRAIL), 99.9);
});

test("block tallies", () => {
  assert.equal(blockKey("20/50/100 SMA stack (15m–1D) is against this trade (required on this risk setting)"), "SMA stack against");
  assert.equal(blockKey("setup edge too weak: edge -0.1"), "setup edge too weak");
  const m = new Map([["a", 1], ["b", 5], ["c", 3], ["d", 2]]);
  assert.equal(topBlocks(m), "b ×5, c ×3, d ×2");
});
