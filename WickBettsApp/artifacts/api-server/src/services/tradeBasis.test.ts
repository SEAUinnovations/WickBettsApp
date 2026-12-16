import { test } from "node:test";
import assert from "node:assert/strict";
import { asBasis, cryptoPlaybookBasis, handBasis, propLaneBasis, strategyBasis, unmatchedBasis } from "./tradeBasis.js";

const lane = {
  id: "lane-1",
  accountId: "acct",
  symbol: "XAUUSD",
  enabled: true,
  type: "smc_confluence",
  timeframe: "15m",
  playbook: "smc_15m",
  managed: true,
  stage: "active",
  stageReason: "score 0.21 over 42 trades",
  stats: { trades: 42, wins: 19, winRate: 0.452, avgR: 0.31, profitFactor: 1.62, score: 0.21, weight: 30, recentAvgR: 0.18, recentTrades: 9, maxDrawdownR: 4.5, lastTradeAt: null },
  gradedAt: new Date("2026-12-15T12:00:00Z"),
} as any;

test("a lane's stat card names the lane and carries its numbers", () => {
  const b = strategyBasis(lane, "Bullish FVG retest at 2630 support, RSI 41");
  assert.equal(b.kind, "lane");
  assert.equal(b.title, "S/R + FVG + RSI · 15m · XAUUSD");
  assert.equal(b.stage, "active");
  assert.equal(b.asOf, "entry");
  assert.equal(b.why, "Bullish FVG retest at 2630 support, RSI 41");
  const v = Object.fromEntries(b.stats.map((s) => [s.label, s.value]));
  assert.equal(v["Win rate"], "45%");
  assert.equal(v["Avg"], "+0.31R");
  assert.equal(v["PF"], "1.62");
  assert.equal(v["Trades"], "42");
  assert.equal(v["Last 30d (9)"], "+0.18R");
  assert.equal(v["Max DD"], "−4.5R");
  // A 45% win rate with a positive expectancy is a good lane, not a bad one.
  assert.equal(b.stats.find((s) => s.label === "Win rate")?.tone, "good");
});

test("an ungraded lane says it has no trades instead of showing zeros", () => {
  const b = strategyBasis({ ...lane, stats: null, stage: "learning" }, null, "current");
  assert.deepEqual(b.stats, [{ label: "Trades", value: "0", tone: "neutral" }]);
  assert.equal(b.asOf, "current");
});

test("prop lanes show the R:R and the CFD lane's record", () => {
  const b = propLaneBasis(
    { id: "smc_15m|MNQ|3", playbook: "smc_15m", symbol: "MNQ", rr: 3, stage: "probation", stageReason: null, stats: { ...lane.stats, shared: { stage: "active", avgR: 0.4, winRate: 0.5, trades: 60, combinedAvgR: 0.35 } }, rs: [], tradesPerDay: 1.4, historyDays: 120, gradedAt: null } as any,
    "short at resistance",
  );
  assert.equal(b.title, "S/R + FVG + RSI · 15m · MNQ · 1:3");
  assert.ok(b.stats.some((s) => s.label === "CFD lane (60)" && s.value === "+0.40R"));
  assert.ok(b.stats.some((s) => s.label === "Per day" && s.value === "1.4"));
});

test("crypto playbooks lead with paper results", () => {
  const b = cryptoPlaybookBasis("trending", { stage: "test", note: null, stats: { paper: { n: 12, winRate: 0.58, avgPct: 6.2, profitFactor: 1.9, days: 8 }, shadow: { n: 40, winRate: 0.5, avgPct: 3, profitFactor: 1.3, days: 14 } } });
  assert.equal(b.title, "Trending playbook");
  assert.equal(b.stats[0]!.value, "58%");
  assert.ok(b.stats.some((s) => s.label === "Shadow (40)"));
});

test("stored snapshots are recognised; junk is not", () => {
  assert.ok(asBasis(strategyBasis(lane)));
  assert.equal(asBasis({ title: 1 }), null);
  assert.equal(asBasis(null), null);
  assert.equal(handBasis().kind, "hand");
  assert.equal(unmatchedBasis().kind, "unmatched");
});
