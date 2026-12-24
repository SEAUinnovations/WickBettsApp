import { test } from "node:test";
import assert from "node:assert/strict";
import { friendlyTokenError, parsePastedCallback } from "./pasteBack.js";

test("paste-back: reads code and state from the localhost address", () => {
  assert.deepEqual(parsePastedCallback("http://localhost:8976/callback?code=abc123&state=xyz&iss=https%3A%2F%2Fagent.robinhood.com"), { code: "abc123", state: "xyz" });
  assert.deepEqual(parsePastedCallback("  ?code=c&state=s  "), { code: "c", state: "s" });
  assert.match((parsePastedCallback("http://localhost:8976/callback?error=access_denied") as { error: string }).error, /access_denied/);
  assert.ok("error" in parsePastedCallback("https://robinhood.com/oauth/error"));
});

test("paste-back: keeps a literal + in the code, and decodes %2B", () => {
  assert.deepEqual(parsePastedCallback("http://localhost:8976/callback?code=a+b%2Bc&state=s"), { code: "a+b+c", state: "s" });
});

test("paste-back: pasting Robinhood's own sign-in page says what to copy instead", () => {
  const r = parsePastedCallback("https://robinhood.com/oauth?response_type=code&client_id=x&state=s") as { error: string };
  assert.match(r.error, /sign-in page/);
  assert.match((parsePastedCallback("  ") as { error: string }).error, /Paste the address/);
});

test("a refused code tells the member to start again; other errors pass through", () => {
  assert.match(friendlyTokenError("invalid_grant")!, /Connect Robinhood again/);
  assert.equal(friendlyTokenError("invalid_client"), null);
  assert.equal(friendlyTokenError(undefined), null);
});
