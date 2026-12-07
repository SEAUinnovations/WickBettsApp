import { test } from "node:test";
import assert from "node:assert/strict";
import { trailStop } from "./trailing.js";

test("no change until the trade is in profit", () => {
  assert.equal(trailStop("buy", 100, 2, 100, 98), null);
  assert.equal(trailStop("buy", 100, 2, 99, 98), null);
});

test("follows the best price at 1R, locks break-even at +1R, tightens at +2R", () => {
  assert.equal(trailStop("buy", 100, 2, 101, 98), 99); // +0.5R → stop at best − 1R
  assert.equal(trailStop("buy", 100, 2, 102, 99), 100.2); // +1R → at least entry + 0.1R
  assert.equal(trailStop("buy", 100, 2, 105, 100.2), 103.5); // +2.5R → best − 0.75R
});

test("never loosens and ignores tiny moves; shorts mirror", () => {
  assert.equal(trailStop("buy", 100, 2, 101, 99.5), null); // would be 99 < 99.5
  assert.equal(trailStop("buy", 100, 2, 101.1, 99), null); // only 0.05R better
  assert.equal(trailStop("sell", 100, 2, 99, 102), 101);
  assert.equal(trailStop("sell", 100, 2, 95, 101), 96.5);
});
