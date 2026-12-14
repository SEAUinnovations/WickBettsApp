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

test("loss limit period: one key per session window; a new session (or the gap after it) starts a new one", async () => {
  const { lossPeriodKey, lossPeriodLabel, LOSS_LIMIT_HALT } = await import("./sessions.js");
  const spec = "ny=08:00-17:00,asia=19:00-04:00";
  // Mon Dec 14 2026, New York time (EST = UTC−5).
  const ny10 = new Date("2026-12-14T15:00:00Z"); // 10:00 NY
  const ny16 = new Date("2026-12-14T21:30:00Z"); // 16:30 NY
  const gap18 = new Date("2026-12-14T23:00:00Z"); // 18:00 NY (between sessions)
  const asia20 = new Date("2026-12-15T01:00:00Z"); // 20:00 NY
  const asia02 = new Date("2026-12-15T07:00:00Z"); // 02:00 NY, same Asia session across midnight
  assert.equal(lossPeriodKey(ny10, spec), lossPeriodKey(ny16, spec));
  assert.notEqual(lossPeriodKey(ny16, spec), lossPeriodKey(gap18, spec));
  assert.notEqual(lossPeriodKey(gap18, spec), lossPeriodKey(asia20, spec));
  assert.equal(lossPeriodKey(asia20, spec), lossPeriodKey(asia02, spec), "Asia spans midnight as one period");
  assert.equal(lossPeriodLabel(ny10, spec), "New York session");
  assert.equal(lossPeriodLabel(gap18, spec), "off-session window");
  assert.ok(LOSS_LIMIT_HALT.test("Session loss limit hit: down 31% this Asia session (limit 30%)"));
  assert.ok(LOSS_LIMIT_HALT.test("Daily loss limit hit: down 31% (limit 30%)"));
  assert.ok(!LOSS_LIMIT_HALT.test("Account blown: cash is gone"));
});

test("a loss-limit halt holds for the rest of its session and lifts when the next one opens", async () => {
  const { lossHaltExpired } = await import("./sessions.js");
  const spec = "ny=08:00-17:00,asia=19:00-04:00";
  const haltedAt = new Date("2026-12-14T06:51:00Z"); // 01:51 NY, Asia session
  const r = "Daily loss limit hit: down 33.17% (limit 30%)";
  assert.equal(lossHaltExpired(r, haltedAt, new Date("2026-12-14T07:00:00Z"), spec), false, "same Asia session: stays halted");
  assert.equal(lossHaltExpired(r, haltedAt, new Date("2026-12-14T09:30:00Z"), spec), true, "after Asia ends (off-session gap): lifts");
  assert.equal(lossHaltExpired("Account blown: cash is gone", haltedAt, new Date("2026-12-15T00:00:00Z"), spec), false, "other halts wait for you");
});
