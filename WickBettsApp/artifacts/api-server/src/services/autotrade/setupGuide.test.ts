import { test } from "node:test";
import assert from "node:assert/strict";
import { cryptoGuide, type GuideInput } from "./setupGuide.js";

const base = (crypto: GuideInput["crypto"]): GuideInput => ({
  termsAccepted: true,
  mode: "demo",
  server: { encryptionKey: true, autotradeEnabled: true, allowLive: false, tradovateOauth: true, tradovateRedirectUri: null, databento: true, tradelockerDeveloperKey: true, cryptoEnabled: true, cryptoLive: false, solanaRpc: true },
  accounts: [],
  gradedAccounts: [],
  propLanesTradable: 0,
  propLanesTotal: 0,
  pendingSignIns: 0,
  copyGroups: [],
  crypto,
});
const c0 = { enabled: false, wallet: false, backedUp: false, mfa: false, owner: false };

test("crypto guide: pump.fun step asks for a connection test until one passes", () => {
  const g = cryptoGuide(base({ ...c0 }));
  const step = g.steps.find((s) => s.key === "pumpfun")!;
  assert.equal(step.status, "todo");
  assert.equal(step.action, "test-crypto");
  assert.equal(g.steps[g.next!]!.key, "pumpfun", "it's the next step after the server");
  assert.match(step.how, /no account, login or official API/);
});

test("crypto guide: a passed test or a live stream ticks the pump.fun step", () => {
  const tested = cryptoGuide(base({ ...c0, lastTest: { at: Date.now(), ok: true } })).steps.find((s) => s.key === "pumpfun")!;
  assert.equal(tested.status, "done");
  const failed = cryptoGuide(base({ ...c0, lastTest: { at: Date.now(), ok: false } })).steps.find((s) => s.key === "pumpfun")!;
  assert.equal(failed.status, "todo");
  const streaming = cryptoGuide(base({ ...c0, feedConnected: true, pumpportalKey: true })).steps.find((s) => s.key === "pumpfun")!;
  assert.equal(streaming.status, "done");
  assert.match(streaming.state!, /PumpSwap stream on/);
});

test("crypto guide: playbook stages are shown", () => {
  const g = cryptoGuide(base({ ...c0, stages: { majors: "test", new_launch: "study", trending: "study" } }));
  assert.equal(g.steps.find((s) => s.key === "playbooks")!.state, "majors: test · new launch: study · trending: study");
});

test("every guide shows the PostQ security step after the server step, without blocking setup", async () => {
  const { buildGuides } = await import("./setupGuide.js");
  const input = base({ ...c0 });
  const off = buildGuides(input);
  for (const g of off.guides) {
    const i = g.steps.findIndex((s) => s.key === "postq");
    assert.ok(i > 0, g.bot);
    assert.equal(g.steps[i]!.status, "optional");
    assert.match(g.steps[i]!.state!, /PostQ node off/);
  }
  const on = buildGuides({ ...input, server: { ...input.server, postq: { configured: true, registered: true, lastHandshakeAt: "2026-12-13T23:10:00.000Z", error: null }, transport: { fingerprint: "ab".repeat(32), source: "env", required: true, sealed: 3, plainSensitive: 0 } } });
  const step = on.guides[2]!.steps.find((s) => s.key === "postq")!;
  assert.equal(step.status, "done");
  assert.match(step.state!, /node live, last handshake 23:10 UTC/);
});
