import { test } from "node:test";
import assert from "node:assert/strict";
import { _resetHandLimit, handLimitStatus, handLockoutFor, handLockoutLimit, nextWindowStart, noteHandTrade, positionOpenMs, seedHandTrades } from "./handLimit.js";

// 10:30 New York (15:30 UTC in December): the New York session.
const ny = new Date("2026-12-16T15:30:00Z");

test("hand trades: ten per session, the eleventh is closed", () => {
  _resetHandLimit();
  for (let i = 1; i <= 10; i++) {
    assert.equal(handLockoutFor("a", `p${i}`, ny, true), false, `trade ${i} allowed`);
    noteHandTrade("a", `p${i}`, ny);
  }
  assert.equal(handLockoutFor("a", "p11", ny, true), true);
  const s = handLimitStatus("a", ny, 10);
  assert.equal(s.used, 10);
  assert.equal(s.locked, true);
  // Off by default: never locked unless switched on for the account.
  assert.equal(handLimitStatus("a", ny).locked, false);
  assert.equal(handLimitStatus("a", ny).enabled, false);
  assert.equal(s.session, "ny");
  // Lifts when the next window opens (New York ends 17:00 ET = 22:00 UTC).
  assert.equal(nextWindowStart(ny).toISOString(), "2026-12-16T22:00:00.000Z");
  const later = new Date("2026-12-17T00:30:00Z"); // 19:30 ET, Asia
  assert.equal(handLockoutFor("a", "p12", later, true), false);
});

test("hand trades: journal seeds the count, re-seen positions don't double count, stale ones are left alone", () => {
  _resetHandLimit();
  seedHandTrades("b", ny, ["x1", "x2", "x3", "x4", "x5", "x6", "x7", "x8", "x9", "x10"]);
  assert.equal(handLockoutFor("b", "x10", ny, true), false, "a position already counted isn't its own excess");
  assert.equal(handLockoutFor("b", "new", ny, false), false, "open at a restart: never closed");
  assert.equal(handLockoutFor("b", "new", ny, true), true);
  noteHandTrade("b", "x1", ny);
  assert.equal(handLimitStatus("b", ny).used, 10);
});

test("hand trades: broker open time read from the row", () => {
  assert.equal(positionOpenMs({ openDate: "1797434116147" }), 1797434116147);
  assert.equal(positionOpenMs({}), null);
});

test("lockout is optional per account and off by default", () => {
  assert.equal(handLockoutLimit(undefined), null);
  assert.equal(handLockoutLimit({}), null);
  assert.equal(handLockoutLimit({ handLockout: { on: false, limit: 5 } }), null);
  assert.equal(handLockoutLimit({ handLockout: { on: true, limit: 5 } }), 5);
});
