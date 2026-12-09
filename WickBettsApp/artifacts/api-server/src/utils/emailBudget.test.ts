import { test } from "node:test";
import assert from "node:assert/strict";
import { emailRoute } from "./emailBudget.js";

test("demo/paper trades go to the digest; live and warnings send now", () => {
  assert.equal(emailRoute({ level: "info", digest: true }, 80, 1), "digest");
  assert.equal(emailRoute({ level: "info", live: true }, 80, 1), "now");
  assert.equal(emailRoute({ level: "warning" }, 80, 1), "now");
  assert.equal(emailRoute({ level: "info" }, 80, 1), "now");
});

test("near the cap, ordinary info waits for the digest; at the cap only critical sends", () => {
  // 90 a day: keep 14 in reserve.
  assert.equal(emailRoute({ level: "info" }, 10, 1), "digest");
  assert.equal(emailRoute({ level: "info", live: true }, 10, 1), "now");
  assert.equal(emailRoute({ level: "warning" }, 0, 1), "skip");
  assert.equal(emailRoute({ level: "critical" }, 1, 1), "now");
  assert.equal(emailRoute({ level: "critical" }, 1, 2), "skip");
});
