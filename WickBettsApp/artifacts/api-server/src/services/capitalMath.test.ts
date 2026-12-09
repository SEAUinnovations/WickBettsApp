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

test("a same-day reset starts the day at the reset amount (no fake 94% loss)", async () => {
  const { dayStartFor } = await import("./capitalMath.js");
  // Account row read just before the reset still says the day started at $8,270.
  assert.equal(dayStartFor({ today: "2026-12-09", equity: 500, accountDayStart: 8270, accountDayStartDate: "2026-12-09", capital: { startUsd: 500, resetDate: "2026-12-09" } }), 500);
  // After the reset, the day's start stays at the reset amount.
  assert.equal(dayStartFor({ today: "2026-12-09", equity: 520, accountDayStart: 500, accountDayStartDate: "2026-12-09", capital: { startUsd: 500, resetDate: "2026-12-09" } }), 500);
  // Next day: rolls to the current equity as before.
  assert.equal(dayStartFor({ today: "2026-12-10", equity: 540, accountDayStart: 500, accountDayStartDate: "2026-12-09", capital: { startUsd: 500, resetDate: "2026-12-09" } }), 540);
  assert.equal(dayStartFor({ today: "2026-12-10", equity: 540, accountDayStart: 530, accountDayStartDate: "2026-12-10", capital: { startUsd: 500, resetDate: "2026-12-09" } }), 530);
});
