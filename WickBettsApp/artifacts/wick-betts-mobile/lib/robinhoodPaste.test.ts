import { test } from "node:test";
import assert from "node:assert/strict";
import { addressToSubmit, hasSignInCode } from "./robinhoodPaste";

const good = `http://localhost:8976/callback?code=abc&state=${"s".repeat(24)}`;

test("only a complete address counts", () => {
  assert.equal(hasSignInCode(good), true);
  assert.equal(hasSignInCode("http://localhost:8976/callback?code=abc&state=s"), false);
  assert.equal(hasSignInCode("https://robinhood.com/oauth?client_id=x"), false);
});

test("the box wins over an unrelated clipboard; the clipboard is used when the box is empty", () => {
  assert.equal(addressToSubmit(good, "groceries"), good);
  assert.equal(addressToSubmit("", good), good);
  assert.equal(addressToSubmit("half an address", good), good);
  assert.equal(addressToSubmit("half an address", "groceries"), "half an address");
  assert.equal(addressToSubmit("", ""), "");
});
