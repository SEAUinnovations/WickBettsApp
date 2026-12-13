import { test } from "node:test";
import assert from "node:assert/strict";
import { isNothingToChange } from "./tradelocker.js";

test("TradeLocker 'Nothing to change' is recognised (the stop is already there)", () => {
  assert.equal(isNothingToChange(new Error("TradeLocker PATCH /trade/positions/504403158271733203 rejected: Reason for rejection: Nothing to change.")), true);
  assert.equal(isNothingToChange(new Error("TradeLocker PATCH /trade/positions/1 rejected: Invalid stop loss")), false);
  assert.equal(isNothingToChange(undefined), false);
});
