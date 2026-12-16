import { test } from "node:test";
import assert from "node:assert/strict";
import { parsePastedCallback } from "./pasteBack.js";

test("paste-back: reads code and state from the localhost address", () => {
  assert.deepEqual(parsePastedCallback("http://localhost:8976/callback?code=abc123&state=xyz&iss=https%3A%2F%2Fagent.robinhood.com"), { code: "abc123", state: "xyz" });
  assert.deepEqual(parsePastedCallback("  ?code=c&state=s  "), { code: "c", state: "s" });
  assert.match((parsePastedCallback("http://localhost:8976/callback?error=access_denied") as { error: string }).error, /access_denied/);
  assert.ok("error" in parsePastedCallback("https://robinhood.com/oauth/error"));
});
