import { test } from "node:test";
import assert from "node:assert/strict";
import { tradeStats } from "./tradeStats.js";
import { cashFlowStep } from "./autotrade/cashFlows.js";

test("statistics match the broker dashboard's", () => {
  const d = (i: number) => new Date(Date.UTC(2026, 11, 1, 10, i));
  const s = tradeStats([
    { pnl: 30, volume: 0.1, closedAt: d(1) },
    { pnl: 20, volume: 0.1, closedAt: d(2) },
    { pnl: -10, volume: 0.2, closedAt: d(3) },
    { pnl: -15, volume: 0.1, closedAt: d(4) },
    { pnl: -5, volume: 0.1, closedAt: d(5) },
    { pnl: 40, volume: 0.1, closedAt: d(6) },
  ]);
  assert.equal(s.totalTrades, 6);
  assert.equal(s.winRate, 0.5);
  assert.equal(s.profitFactor, 3);
  assert.equal(s.totalVolume, 0.7);
  assert.equal(s.consecutiveWins, 2);
  assert.equal(s.consecutiveLosses, 3);
  assert.equal(s.netProfit, 60);
  assert.equal(s.averageWin, 30);
  assert.equal(s.averageLoss, -10);
  assert.equal(s.riskReward, 3);
  assert.equal(s.bestTrade, 40);
  assert.equal(s.worstTrade, -15);
  const empty = tradeStats([]);
  assert.equal(empty.totalTrades, 0);
  assert.equal(empty.profitFactor, 0);
});

test("deposits: first cash, then unexplained changes confirmed by a second read", () => {
  const t0 = 1_000_000;
  const init = cashFlowStep({ baselineUsd: null, depositsUsd: null, withdrawalsUsd: null, pending: null }, 194.11, 0, t0);
  assert.deepEqual(init, { kind: "init", baselineUsd: 194.11, depositsUsd: 194.11, withdrawalsUsd: 0, flowsAtBaselineUsd: 194.11 });
  assert.deepEqual(cashFlowStep({ baselineUsd: null, depositsUsd: 500, withdrawalsUsd: 0, pending: null }, 194.11, 0, t0), { kind: "init", baselineUsd: 194.11, depositsUsd: 500, withdrawalsUsd: 0, flowsAtBaselineUsd: 500 }, "your totals are kept");
  // After you edit the totals (e.g. deposits $1,000 with past trades), the baseline resets: no phantom flow.
  assert.deepEqual(cashFlowStep({ baselineUsd: 194.11, flowsAtBaselineUsd: 1000, depositsUsd: 1000, withdrawalsUsd: 0, pending: null }, 194.11, 0, t0), { kind: "none", clearPending: false });
  const st = { baselineUsd: 194.11, depositsUsd: 194.11, withdrawalsUsd: 0, pending: null };
  // A winning trade explains the change: nothing recorded.
  assert.deepEqual(cashFlowStep(st, 214.11, 20, t0), { kind: "none", clearPending: false });
  // $300 deposit: seen once (pending), then confirmed 5+ min later.
  const p = cashFlowStep(st, 494.11, 0, t0);
  assert.equal(p.kind, "pending");
  assert.equal(cashFlowStep({ ...st, pending: (p as any).pending }, 494.11, 0, t0 + 60_000).kind, "none", "too soon");
  const dep = cashFlowStep({ ...st, pending: (p as any).pending }, 494.11, 0, t0 + 6 * 60_000);
  assert.deepEqual(dep, { kind: "deposit", amount: 300, depositsUsd: 494.11, withdrawalsUsd: 0 });
  // Then a $100 withdrawal.
  const st2 = { baselineUsd: 194.11, depositsUsd: 494.11, withdrawalsUsd: 0, pending: { amount: -100, at: t0 } };
  assert.deepEqual(cashFlowStep(st2, 394.11, 0, t0 + 6 * 60_000), { kind: "withdrawal", amount: 100, depositsUsd: 494.11, withdrawalsUsd: 100 });
  // A blip that goes away clears the pending flow.
  assert.deepEqual(cashFlowStep({ ...st, pending: { amount: 50, at: t0 } }, 194.11, 0, t0 + 6 * 60_000), { kind: "none", clearPending: true });
});

test("a cash gap after estimated closes is spread over those trades, to the cent", async () => {
  const { spreadCorrection } = await import("./autotrade/cashFlows.js");
  const fixed = spreadCorrection([{ id: "a", pnl: -0.5 }, { id: "b", pnl: -6.19 }, { id: "c", pnl: -4.43 }, { id: "d", pnl: -16.7 }], -60.29);
  const before = -0.5 - 6.19 - 4.43 - 16.7;
  const after = fixed.reduce((s, f) => s + f.pnl, 0);
  assert.ok(Math.abs(after - (before - 60.29)) < 0.005);
  assert.ok(fixed[3]!.pnl < fixed[0]!.pnl, "the biggest estimate takes the biggest share");
});
