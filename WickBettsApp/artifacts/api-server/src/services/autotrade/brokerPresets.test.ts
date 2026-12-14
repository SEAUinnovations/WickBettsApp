import { test } from "node:test";
import assert from "node:assert/strict";
import { ADMIN_LIVE_ACCOUNT, brokerPresets, findAccountByNumber, genesisSignupUrl, parseAccountNumber, presetLabelFor, serverOrDefault } from "./brokerPresets.js";

test("blank server becomes GenFX; typed server is kept", () => {
  assert.equal(serverOrDefault(""), "GenFX");
  assert.equal(serverOrDefault(undefined), "GenFX");
  assert.equal(serverOrDefault("  "), "GenFX");
  assert.equal(serverOrDefault(" GenFX-Live "), "GenFX-Live");
});

test("account numbers: L# is live, D# is demo, digits kept", () => {
  assert.deepEqual(parseAccountNumber("L#931145"), { environment: "live", digits: "931145" });
  assert.deepEqual(parseAccountNumber("d#2682389"), { environment: "demo", digits: "2682389" });
  assert.deepEqual(parseAccountNumber("#931145"), { environment: null, digits: "931145" });
  assert.equal(parseAccountNumber("L#"), null);
  assert.equal(parseAccountNumber(42), null);
});

test("finds the account by id or by the number in its name", () => {
  const accounts = [{ id: "100", name: "#100" }, { id: "931145", name: "L#931145" }];
  assert.equal(findAccountByNumber(accounts, "L#931145")?.id, "931145");
  assert.equal(findAccountByNumber([{ id: "x1", name: "Account 931145" }], "931145")?.id, "x1");
  assert.equal(findAccountByNumber(accounts, "L#5"), null);
});

test("WICKBOT label only for the owner's live GenFX account", () => {
  assert.equal(presetLabelFor("live", "GenFX", { id: "931145", name: "#931145" }), "WICKBOT");
  assert.equal(presetLabelFor("live", "genfx", { id: "931145", name: "#931145" }), "WICKBOT");
  assert.equal(presetLabelFor("demo", "GenFX", { id: "931145", name: "#931145" }), null);
  assert.equal(presetLabelFor("live", "GenFX", { id: "111", name: "#111" }), null);
  assert.equal(ADMIN_LIVE_ACCOUNT.environment, "live");
});

test("signup link carries the WickBetts affiliate code; env can override with https only", () => {
  assert.equal(genesisSignupUrl({}), "https://dashboard.genesisfxmarkets.com/auth/register?ref=GFX11D25B98");
  assert.equal(genesisSignupUrl({ GENESISFX_SIGNUP_URL: "https://example.com/r?ref=NEW" }), "https://example.com/r?ref=NEW");
  assert.equal(genesisSignupUrl({ GENESISFX_SIGNUP_URL: "javascript:alert(1)" }), "https://dashboard.genesisfxmarkets.com/auth/register?ref=GFX11D25B98");
  const p = brokerPresets({});
  assert.equal(p.genesisfx.server, "GenFX");
  assert.ok(p.genesisfx.signupUrl.includes("ref=GFX11D25B98"));
  assert.equal(p.adminLive.label, "WICKBOT");
});
