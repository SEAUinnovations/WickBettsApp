import { test } from "node:test";
import assert from "node:assert/strict";
import { biggestDrop, buildFunnel } from "./signupFunnelCore.js";

test("counts each step within the cohort", () => {
  const rows = buildFunnel(["a", "b", "c", "d"], { paid: ["a", "b", "c", "x"], unlocked: ["a", "b"], built: ["a", "b"], signed: ["a"], adopted: ["a", "a"] });
  assert.deepEqual(rows.map((r) => r.count), [4, 3, 2, 2, 1, 1, 0, 0]);
  assert.equal(rows[1].pctOfSignups, 75);
  assert.equal(rows[2].pctOfPrevious, 66.7);
  assert.equal(rows[6].pctOfPrevious, 0);
  assert.equal(biggestDrop(rows), "paid");
});

test("empty cohort", () => {
  const rows = buildFunnel([], {});
  assert.equal(rows[0].count, 0);
  assert.equal(rows[3].pctOfSignups, 0);
  assert.equal(biggestDrop(rows), null);
});
