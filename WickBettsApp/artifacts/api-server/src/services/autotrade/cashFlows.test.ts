import { test } from "node:test";
import assert from "node:assert/strict";
import { awaitingStep, manualFlowLanded, matchesAuto, unexplainedCash } from "./cashFlowMath.js";

// Deposits / withdrawals logged by hand (Journal → Deposit / Withdrawal).

test("unexplained cash: nothing before the first read; trades and recorded flows explain the rest", () => {
  assert.equal(unexplainedCash({ baselineUsd: null, depositsUsd: null, withdrawalsUsd: null, pending: null }, 100, 0), null);
  const st = { baselineUsd: 500, flowsAtBaselineUsd: 500, depositsUsd: 500, withdrawalsUsd: 0, pending: null };
  assert.equal(unexplainedCash(st, 520, 20), 0, "a $20 win is explained");
  assert.equal(unexplainedCash(st, 720, 20), 200, "$200 more than the trades explain");
});

test("hand-logged flow: landed when it explains the gap, awaiting when the cash hasn't moved", () => {
  assert.equal(manualFlowLanded(200, 200, 720), true, "deposit already in the cash");
  assert.equal(manualFlowLanded(0, 200, 520), false, "deposit not in the cash yet");
  assert.equal(manualFlowLanded(-100, -100, 400), true, "withdrawal already out");
  assert.equal(manualFlowLanded(null, 200, 0), true, "no reads yet");
});

test("awaiting flow: waits while missing, lands when the cash catches up, steps aside otherwise", () => {
  // Logged +200 (already in the totals) before it arrived: the cash looks 200 short.
  assert.equal(awaitingStep(-200, 200, 500), "wait");
  assert.equal(awaitingStep(0, 200, 700), "landed");
  assert.equal(awaitingStep(-600, 200, 100), null, "something else moved: the detector handles it");
});

test("a hand entry matches an automatic one of the same kind and amount, once", () => {
  const auto = { source: "auto" as const, kind: "deposit" as const, amount: 250, signed: 250 };
  assert.equal(matchesAuto(auto, "deposit", 250), true);
  assert.equal(matchesAuto(auto, "deposit", 251), true, "within $1");
  assert.equal(matchesAuto(auto, "withdrawal", 250), false);
  assert.equal(matchesAuto({ ...auto, confirmedBy: "x" }, "deposit", 250), false, "already confirmed");
  assert.equal(matchesAuto({ ...auto, source: "manual" as const }, "deposit", 250), false);
});
