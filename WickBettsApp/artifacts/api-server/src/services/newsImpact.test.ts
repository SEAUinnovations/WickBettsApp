import { test } from "node:test";
import assert from "node:assert/strict";
import { isBreaking } from "../services/newsImpact.js";

test("breaking = market-moving headline from the last 3 hours", () => {
  const now = Date.parse("2026-12-14T15:00:00Z");
  const recent = new Date(now - 30 * 60_000).toISOString();
  const old = new Date(now - 5 * 3_600_000).toISOString();
  assert.equal(isBreaking({ headline: "Fed raises interest rates", publishedAt: recent }, now), true);
  assert.equal(isBreaking({ headline: "Fed raises interest rates", publishedAt: old }, now), false);
  assert.equal(isBreaking({ headline: "Ten gift ideas for the holidays", publishedAt: recent }, now), false);
});
