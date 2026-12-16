import { test } from "node:test";
import assert from "node:assert/strict";
import { _resetApprovals, approvalChartFor, approveTrade, HUMAN_CHECK, listApprovals, needsHuman, requestApproval, skipTrade, staleReason, waitFor } from "./tradeApprovals.js";
import { gradeLane, stageFor, type SimTrade } from "./pipeline.js";

const base = {
  bot: "genesisfx" as const, accountId: "a", accountLabel: "WICKBOT", symbol: "XAUUSD", side: "buy" as const, size: 0.04,
  entry: 3690, stop: 3680, target: 3715, riskAmount: 40, currency: "USD", lane: "Asia level reversal · 15m · XAUUSD",
  laneWinRate: 0.3, laneAvgR: 0.4, edgeP: 0.42, edgeEv: 0.47, why: "test",
};

test("only LIVE lanes under 40% wins ask a human; demo never does", () => {
  assert.equal(needsHuman(true, 0.3), true);
  assert.equal(needsHuman(true, 0.55), false);
  assert.equal(needsHuman(false, 0.2), false);
  assert.equal(needsHuman(true, null), false);
  assert.equal(waitFor(5 * 60_000), HUMAN_CHECK.minWaitMs);
  assert.equal(waitFor(4 * 3_600_000), HUMAN_CHECK.maxWaitMs);
});

test("price check on approve: near the entry and not past stop or target", () => {
  assert.equal(staleReason(base, 3691), null);
  assert.match(staleReason(base, 3694)!, /price moved/); // 4 > 30% of a 10 stop
  assert.match(staleReason(base, 3679)!, /past the stop/);
  assert.match(staleReason({ ...base, side: "sell", stop: 3700, target: 3665 }, 3701)!, /past the stop/);
});

test("approve places once; skip and expiry never place", async () => {
  _resetApprovals();
  let placed = 0;
  const t = requestApproval("lane:1", { ...base, expiresAt: Date.now() + 60_000 }, async () => {
    placed++;
    return "Placed";
  })!;
  assert.equal(requestApproval("lane:1", { ...base, expiresAt: Date.now() + 60_000 }, async () => "x"), null, "one request per signal");
  const [a, b] = await Promise.allSettled([approveTrade(t.id), approveTrade(t.id)]);
  assert.equal(placed, 1, "a double tap places once");
  assert.equal(a.status === "fulfilled" ? a.value.status : null, "placed");
  assert.equal(b.status, "rejected");

  const s = requestApproval("lane:2", { ...base, expiresAt: Date.now() + 60_000 }, async () => {
    placed++;
    return "x";
  })!;
  assert.equal(skipTrade(s.id).status, "skipped");
  await assert.rejects(approveTrade(s.id), /Already skipped/);

  const e = requestApproval("lane:3", { ...base, expiresAt: Date.now() - 1 }, async () => {
    placed++;
    return "x";
  })!;
  assert.equal(listApprovals().find((x) => x.id === e.id)!.status, "expired");
  await assert.rejects(approveTrade(e.id), /Already expired/);
  assert.equal(placed, 1);

  const f = requestApproval("lane:4", { ...base, expiresAt: Date.now() + 60_000 }, async () => {
    throw new Error("Not placed: price moved");
  })!;
  const out = await approveTrade(f.id);
  assert.equal(out.status, "failed");
  assert.match(out.result!, /price moved/);
});

test("a low win-rate lane that makes money isn't benched; one that doesn't is", () => {
  const NOW = Date.UTC(2026, 11, 16);
  const mk = (rs: number[]): SimTrade[] => rs.map((r, i) => ({ t: NOW - (rs.length - i) * 86_400_000, side: "buy", r, outcome: r > 0 ? "target" : "stop", bars: 5 }));
  // 25% wins at +4R, 75% at −1R: +0.25R a trade.
  const owner = mk(Array.from({ length: 80 }, (_, i) => (i % 4 === 0 ? 4 : -1)));
  assert.notEqual(stageFor(gradeLane(owner, NOW)).stage, "benched");
  // 25% wins at +2R: −0.25R a trade.
  const bad = mk(Array.from({ length: 80 }, (_, i) => (i % 4 === 0 ? 2 : -1)));
  assert.equal(stageFor(gradeLane(bad, NOW)).stage, "benched");
  // Under 15%: never, whatever the average.
  const rare = mk(Array.from({ length: 80 }, (_, i) => (i % 10 === 0 ? 12 : -1)));
  assert.equal(stageFor(gradeLane(rare, NOW)).stage, "benched");
});

test("a request keeps its chart snapshot", () => {
  _resetApprovals();
  const t = requestApproval("lane:chart", { ...base, expiresAt: Date.now() + 60_000 }, async () => "x", "iVBORw0KGgo=")!;
  assert.equal(t.hasChart, true);
  assert.equal(approvalChartFor(t.id), "iVBORw0KGgo=");
  const n = requestApproval("lane:nochart", { ...base, expiresAt: Date.now() + 60_000 }, async () => "x")!;
  assert.equal(n.hasChart, false);
  assert.equal(approvalChartFor(n.id), null);
});
