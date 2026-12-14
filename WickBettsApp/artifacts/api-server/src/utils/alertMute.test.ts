import { test } from "node:test";
import assert from "node:assert/strict";
import { isMuted } from "./alertMute.js";

test("notifications on: nothing is muted", () => {
  assert.equal(isMuted({ level: "info", accountId: "a" }, { notificationsEnabled: true, environment: "demo" }), false);
  assert.equal(isMuted({ level: "info", accountId: "a" }, { notificationsEnabled: true, environment: "live" }), false);
});

test("notifications off: demo alerts of every level are muted", () => {
  for (const level of ["info", "warning", "critical"]) assert.equal(isMuted({ level, accountId: "a" }, { notificationsEnabled: false, environment: "demo" }), true, level);
});

test("notifications off on LIVE: info and warnings muted, critical still sends", () => {
  assert.equal(isMuted({ level: "info", accountId: "a" }, { notificationsEnabled: false, environment: "live" }), true);
  assert.equal(isMuted({ level: "warning", accountId: "a" }, { notificationsEnabled: false, environment: "live" }), true);
  assert.equal(isMuted({ level: "critical", accountId: "a" }, { notificationsEnabled: false, environment: "live" }), false);
});

test("alerts not tied to an account are never muted", () => {
  assert.equal(isMuted({ level: "info" }, { notificationsEnabled: false, environment: "demo" }), false);
  assert.equal(isMuted({ level: "info", accountId: "gone" }, null), false);
});
