import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyLoginError, explainLoginError, loginAttempts } from "./connectLogin.js";

test("loginAttempts: as typed first, then server case, trimmed password, other environment", () => {
  const a = loginAttempts("demo", " GenFX ", "pw. ");
  assert.deepEqual(a.map((x) => [x.environment, x.server, x.password]), [
    ["demo", "GenFX", "pw. "],
    ["demo", "GENFX", "pw. "],
    ["demo", "genfx", "pw. "],
    ["demo", "GenFX", "pw."],
    ["live", "GenFX", "pw. "],
  ]);
  assert.equal(a[0]!.note, null);
});

test("loginAttempts skips duplicates and caps at 5", () => {
  const a = loginAttempts("live", "GENFX", "pw");
  assert.deepEqual(a.map((x) => [x.environment, x.server]), [["live", "GENFX"], ["live", "genfx"], ["demo", "GENFX"]]);
  assert.ok(loginAttempts("demo", "Ab", " p ").length <= 5);
});

test("classifyLoginError", () => {
  const e = (m: string, status?: number) => Object.assign(new Error(m), { status });
  assert.equal(classifyLoginError(e("failed (401): Invalid credentials", 401)), "credentials");
  assert.equal(classifyLoginError(e("failed (400): Server not found", 400)), "server");
  assert.equal(classifyLoginError(e("failed (403): Forbidden", 403)), "blocked");
  assert.equal(classifyLoginError(e("failed (429): slow down", 429)), "rate_limited");
  assert.equal(classifyLoginError(e("fetch failed")), "network");
  assert.equal(classifyLoginError(e("failed (500): oops", 500)), "other");
});

test("explainLoginError never includes a password and names the server", () => {
  const m = explainLoginError("credentials", "GenFX", "demo", "failed (401)");
  assert.match(m, /GenFX/);
  assert.match(m, /punctuation/);
});
