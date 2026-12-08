import { test } from "node:test";
import assert from "node:assert/strict";
import { activeSession, parseSessions, sessionWindowStart, LIVE_TRADES_PER_SESSION } from "./sessions.js";

test("New York and Asia windows in New York time, DST-aware", () => {
  // Winter (EST, UTC-5)
  assert.equal(activeSession(new Date("2026-12-07T13:00:00Z")), "ny"); // 08:00 NY
  assert.equal(activeSession(new Date("2026-12-07T21:59:00Z")), "ny"); // 16:59
  assert.equal(activeSession(new Date("2026-12-07T22:00:00Z")), null); // 17:00
  assert.equal(activeSession(new Date("2026-12-08T00:00:00Z")), "asia"); // 19:00
  assert.equal(activeSession(new Date("2026-12-08T08:59:00Z")), "asia"); // 03:59
  assert.equal(activeSession(new Date("2026-12-08T09:00:00Z")), null); // 04:00
  // Summer (EDT, UTC-4): 08:00 NY is 12:00 UTC
  assert.equal(activeSession(new Date("2026-07-07T12:00:00Z")), "ny");
  assert.equal(activeSession(new Date("2026-07-07T11:59:00Z")), null);
});

test("custom windows", () => {
  assert.deepEqual(parseSessions("ny=09:30-16:00, junk"), [{ name: "ny", start: 570, end: 960 }]);
  assert.equal(activeSession(new Date("2026-12-07T14:00:00Z"), "ny=09:30-16:00"), null); // 09:00 NY
});

test("session window start: NY session opened at 08:00 New York; gap starts at 17:00", () => {
  // Tue 2026-12-08 10:20 New York (15:20 UTC): NY session since 08:00 NY = 13:00 UTC.
  assert.equal(sessionWindowStart(new Date("2026-12-08T15:20:00Z")).toISOString(), "2026-12-08T13:00:00.000Z");
  // 17:30 New York: off-session gap since 17:00 NY = 22:00 UTC.
  assert.equal(sessionWindowStart(new Date("2026-12-08T22:30:00Z")).toISOString(), "2026-12-08T22:00:00.000Z");
  // 21:00 New York: Asia since 19:00 NY = 00:00 UTC next day.
  assert.equal(sessionWindowStart(new Date("2026-12-09T02:00:00Z")).toISOString(), "2026-12-09T00:00:00.000Z");
  assert.equal(LIVE_TRADES_PER_SESSION, 5);
});
