import { test } from "node:test";
import assert from "node:assert/strict";
import { capitalEquity, isSizeSkip, optionsEntryBudget } from "./capitalMath.js";

test("capital equity: start + realized since reset + open P&L", () => {
  assert.equal(capitalEquity(500, 42.5, -10.25), 532.25);
  assert.equal(capitalEquity(500, -120, 0), 380);
});

test("size skips are recognised from both runners' messages", () => {
  assert.ok(isSizeSkip("Minimum 0.01 lot would risk 61.20, over the 50.00 budget"));
  assert.ok(isSizeSkip("1 MNQZ6 risks $120, over the 10.00% budget ($50)"));
  assert.ok(!isSizeSkip("Daily loss limit hit"));
});

test("options budget: half the account, never more than what's free", () => {
  assert.equal(optionsEntryBudget(500, 0), 250);
  assert.equal(optionsEntryBudget(500, 400), 100);
  assert.equal(optionsEntryBudget(500, 600), 0);
});
