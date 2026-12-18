import { test } from "node:test";
import assert from "node:assert/strict";
import { atmIv, dividendBlock, earningsBlock, ivBlock, ivStats, IV_MIN_DAYS } from "./eventRules.js";
import { performanceReport } from "./report.js";

test("earnings inside the hold block day trades and swings, not 0DTE", () => {
  assert.match(earningsBlock("day", "2026-12-18", "2026-12-21", "2026-12-21")!, /crushed/);
  assert.match(earningsBlock("swing", "2026-12-18", "2027-01-05", "2026-12-30")!, /inside the hold/);
  assert.equal(earningsBlock("day", "2026-12-18", "2026-12-21", "2026-12-22"), null);
  assert.equal(earningsBlock("0dte", "2026-12-18", "2026-12-18", "2026-12-18"), null);
  assert.equal(earningsBlock("swing", "2026-12-18", "2027-01-05", null), null);
});

test("ex-dividend: only calls, only after today, only large dividends", () => {
  const divs = [{ exDate: "2026-12-22", amount: 1 }];
  assert.match(dividendBlock("call", "2026-12-18", "2026-12-30", 100, divs)!, /ex-dividend 2026-12-22/);
  assert.equal(dividendBlock("put", "2026-12-18", "2026-12-30", 100, divs), null);
  assert.equal(dividendBlock("call", "2026-12-22", "2026-12-30", 100, divs), null);
  assert.equal(dividendBlock("call", "2026-12-18", "2026-12-30", 1000, divs), null); // 0.1%
});

test("IV rank blocks buyers only with enough history", () => {
  const hist = Array.from({ length: IV_MIN_DAYS }, (_, i) => ({ day: `2026-${String(1 + Math.floor(i / 28)).padStart(2, "0")}-${String(1 + (i % 28)).padStart(2, "0")}`, iv: 0.2 + (i % 10) / 100 }));
  const top = ivStats(hist, 0.29);
  assert.equal(top.days, IV_MIN_DAYS);
  assert.ok(top.rank! >= 0.8);
  assert.match(ivBlock(top)!, /IV rank/);
  assert.equal(ivBlock(ivStats(hist, 0.22)), null);
  assert.equal(ivBlock(ivStats(hist.slice(0, 20), 0.29)), null);
  assert.equal(ivStats([], 0.3).rank, null);
  assert.equal(atmIv([{ strike: 99, type: "call", iv: 0.3 }, { strike: 101, type: "put", iv: 0.34 }, { strike: 120, type: "call", iv: 0.6 }], 100), 0.32);
  assert.equal(atmIv([], 100), null);
});

test("report: equity curve, drawdown, streaks and the luck check", () => {
  const trades = [
    { day: "2026-12-01", pnlUsd: 100, r: 1, group: "A" },
    { day: "2026-12-02", pnlUsd: -50, r: -0.5, group: "A" },
    { day: "2026-12-03", pnlUsd: -50, r: -0.5, group: "B" },
    { day: "2026-12-04", pnlUsd: 120, r: 1.2, group: "B" },
    { day: "2026-12-05", pnlUsd: 30, r: 0.3, group: "A" },
  ];
  const r = performanceReport(trades, 1000);
  assert.equal(r.trades, 5);
  assert.equal(r.totalUsd, 150);
  assert.equal(r.endEquity, 1150);
  assert.equal(r.returnPct, 15);
  assert.equal(r.maxDrawdownUsd, 100);
  assert.equal(r.maxDrawdownPct, 9.09);
  assert.equal(r.maxDrawdownDays, 3);
  assert.equal(r.longestLosingStreak, 2);
  assert.equal(r.profitFactor, 2.5);
  assert.equal(r.payoff, 1.67);
  assert.ok(r.sharpe !== null && r.sharpe > 0);
  assert.match(r.verdict, /far too few/);
  assert.deepEqual(r.byGroup.map((g) => g.group), ["A", "B"]);
  const empty = performanceReport([], 1000);
  assert.equal(empty.endEquity, 1000);
  assert.match(empty.verdict, /No closed/);
});
