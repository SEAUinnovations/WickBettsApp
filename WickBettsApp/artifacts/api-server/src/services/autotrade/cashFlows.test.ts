import { test } from "node:test";
import assert from "node:assert/strict";
import { awaitingLanding, awaitingStep, clearlyMoneyMoved, manualFlowLanded, matchesAuto, matchesAutoLoose, unexplainedCash } from "./cashFlowMath.js";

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

test("Dec 15: $50 withdrawal logged, $150.97 sent to the wallet — the broker's figure stands", () => {
  // Before it leaves: the logged −50 makes the cash look 50 high.
  assert.deepEqual(awaitingLanding(50, -50, 919.25), { kind: "wait" });
  // Part of it out: still waiting.
  assert.deepEqual(awaitingLanding(30, -50, 899), { kind: "wait" });
  // Exactly the logged amount out.
  assert.deepEqual(awaitingLanding(0.4, -50, 869), { kind: "landed", extra: 0 });
  // $150.97 out: lands, with $100.97 more taken as the same withdrawal.
  assert.deepEqual(awaitingLanding(-100.97, -50, 768.28), { kind: "landed", extra: -100.97 });
  // Deposit bigger than logged.
  assert.deepEqual(awaitingLanding(400, 200, 1100), { kind: "landed", extra: 400 });
});

test("a smaller hand entry confirms a bigger automatic one from the last 24h", () => {
  const now = new Date("2026-12-15T23:10:00Z");
  const auto = { source: "auto" as const, kind: "withdrawal" as const, amount: 150.97, signed: -150.97 };
  assert.equal(matchesAutoLoose(auto, "withdrawal", 50, new Date("2026-12-15T23:05:00Z"), now), true);
  assert.equal(matchesAutoLoose(auto, "withdrawal", 200, new Date("2026-12-15T23:05:00Z"), now), false, "logged more than found");
  assert.equal(matchesAutoLoose(auto, "withdrawal", 50, new Date("2026-12-14T20:00:00Z"), now), false, "older than 24h");
  assert.equal(matchesAutoLoose(auto, "deposit", 50, new Date("2026-12-15T23:05:00Z"), now), false);
});

test("transfers far bigger than the trades since the check are money moved, not trading", () => {
  assert.equal(clearlyMoneyMoved(319.03, 27.6), true, "deposit with two small gold losses closed");
  assert.equal(clearlyMoneyMoved(-150.97, 0), true);
  assert.equal(clearlyMoneyMoved(-57, 19), false, "missed SOLUSD loss: fees / trades, not a withdrawal");
  assert.equal(clearlyMoneyMoved(-8.14, 0), false);
});
