import { test } from "node:test";
import assert from "node:assert/strict";
import { nyRegularSession } from "./marketHours.js";

test("New York regular session: weekdays 9:30–16:00 ET", () => {
  assert.equal(nyRegularSession(new Date("2026-12-14T15:00:00Z")), true); // Mon 10:00 ET
  assert.equal(nyRegularSession(new Date("2026-12-14T14:29:00Z")), false); // 9:29 ET
  assert.equal(nyRegularSession(new Date("2026-12-14T21:00:00Z")), false); // 16:00 ET
  assert.equal(nyRegularSession(new Date("2026-12-15T04:00:00Z")), false); // Mon 23:00 ET (22:00 CT)
  assert.equal(nyRegularSession(new Date("2026-12-12T16:00:00Z")), false); // Saturday
});
