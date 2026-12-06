import { test } from "node:test";
import assert from "node:assert/strict";
import { runBacktest, computeMetrics, type BacktestConfig } from "./backtest.js";
import type { Bar, TradeIdea } from "./strategy.js";
import type { RiskRules } from "./risk.js";

const TF = 3_600_000;
// Wednesday 2026-12-09 00:00 UTC
const T0 = Date.UTC(2026, 11, 9);
const rules: RiskRules = {
  riskPerTradePct: 1,
  maxDailyLossPct: 50,
  maxOpenPositions: 1,
  maxTradesPerDay: 50,
  maxLotsPerOrder: 100,
  sessionStartUtc: "00:00",
  sessionEndUtc: "00:00",
};

function cfg(bars: Bar[], evaluate: (w: Bar[]) => TradeIdea | null, extra: Partial<BacktestConfig> = {}): BacktestConfig {
  return {
    bars,
    tfMs: TF,
    evaluate,
    warmup: 1,
    window: 50,
    rewardRiskRatio: 2,
    rules,
    startEquity: 10_000,
    contractSize: 1,
    quoteToAccount: 1,
    spread: 0,
    commissionPerLot: 0,
    oosFraction: 0.3,
    ...extra,
  };
}

const flatBar = (i: number, c: number, h = c + 0.5, l = c - 0.5): Bar => ({ t: T0 + i * TF, o: c, h, l, c });

test("buy hits target: +2R, entry at next open", () => {
  const bars = [flatBar(0, 100), flatBar(1, 100), flatBar(2, 100), flatBar(3, 103, 105, 101)];
  let fired = false;
  const r = runBacktest(
    cfg(bars, (w) => {
      if (fired || w.length < 2) return null;
      fired = true;
      return { side: "buy", referencePrice: 100, stopDistance: 2, barTime: w.at(-1)!.t, reason: "test" };
    }),
  );
  assert.equal(r.all.trades, 1);
  const t = r.trades[0];
  assert.equal(t.entry, 100);
  assert.equal(t.outcome, "target");
  assert.equal(t.exit, 104);
  assert.ok(Math.abs(t.r - 2) < 1e-9);
  // 1% of 10,000 = 100 risk / (2 points × 1) = 50 lots
  assert.equal(t.lots, 50);
  assert.ok(Math.abs(r.endEquity - 10_200) < 1e-6);
});

test("bar touching both stop and target counts as a stop (pessimistic)", () => {
  const bars = [flatBar(0, 100), flatBar(1, 100), flatBar(2, 100, 110, 90)];
  let fired = false;
  const r = runBacktest(cfg(bars, () => (fired ? null : ((fired = true), { side: "buy", referencePrice: 100, stopDistance: 2, barTime: 0, reason: "t" }))));
  assert.equal(r.trades[0].outcome, "stop");
  assert.ok(Math.abs(r.trades[0].r + 1) < 1e-9);
});

test("gap through the stop exits at the open, losing more than 1R", () => {
  const bars = [flatBar(0, 100), flatBar(1, 100), flatBar(2, 100), { t: T0 + 3 * TF, o: 95, h: 96, l: 94, c: 95 }];
  let fired = false;
  const r = runBacktest(cfg(bars, () => (fired ? null : ((fired = true), { side: "buy", referencePrice: 100, stopDistance: 2, barTime: 0, reason: "t" }))));
  assert.equal(r.trades[0].exit, 95);
  assert.ok(r.trades[0].r < -2);
});

test("spread and commission reduce results", () => {
  const bars = [flatBar(0, 100), flatBar(1, 100), flatBar(2, 100), flatBar(3, 103, 105, 101)];
  const mk = () => {
    let fired = false;
    return () => (fired ? null : ((fired = true), { side: "buy" as const, referencePrice: 100, stopDistance: 2, barTime: 0, reason: "t" }));
  };
  const clean = runBacktest(cfg(bars, mk()));
  const costly = runBacktest(cfg(bars, mk(), { spread: 0.5, commissionPerLot: 1 }));
  assert.ok(costly.endEquity < clean.endEquity);
  assert.equal(costly.trades[0].entry, 100.5);
});

test("context gate blocks or halves size", () => {
  const bars = [flatBar(0, 100), flatBar(1, 100), flatBar(2, 100), flatBar(3, 103, 105, 101)];
  const mk = () => {
    let fired = false;
    return () => (fired ? null : ((fired = true), { side: "buy" as const, referencePrice: 100, stopDistance: 2, barTime: 0, reason: "t" }));
  };
  const vetoed = runBacktest(cfg(bars, mk(), { context: () => ({ ok: false, sizeMultiplier: 0, reason: "Market context against the trade" }) }));
  assert.equal(vetoed.all.trades, 0);
  assert.equal(vetoed.blocked["Market context against the trade"], 1);
  const half = runBacktest(cfg(bars, mk(), { context: () => ({ ok: true, sizeMultiplier: 0.5, reason: "half" }) }));
  assert.equal(half.trades[0].lots, 25);
});

test("weekend entries are blocked by the live risk rules", () => {
  const sat = Date.UTC(2026, 11, 12, 10);
  const bars = [0, 1, 2, 3].map((i) => ({ ...flatBar(i, 100), t: sat + i * TF }));
  const r = runBacktest(cfg(bars, () => ({ side: "buy", referencePrice: 100, stopDistance: 2, barTime: 0, reason: "t" })));
  assert.equal(r.all.trades, 0);
  assert.ok(Object.keys(r.blocked).some((k) => k.includes("weekend")));
});

test("metrics: win rate, profit factor, drawdown, streak", () => {
  const mk = (pnl: number) => ({ pnl, r: pnl / 100 }) as any;
  const m = computeMetrics([mk(200), mk(-100), mk(-100), mk(300)], 10_000);
  assert.equal(m.winRate, 50);
  assert.equal(m.profitFactor, 2.5);
  assert.equal(m.maxConsecutiveLosses, 2);
  assert.ok(Math.abs(m.maxDrawdownPct - (200 / 10_200) * 100) < 1e-9);
  assert.ok(Math.abs(m.expectancyR - 0.75) < 1e-9);
});

test("verdict needs enough out-of-sample trades; win-rate target reported separately", () => {
  const bars = [flatBar(0, 100), flatBar(1, 100), flatBar(2, 100), flatBar(3, 103, 105, 101)];
  let fired = false;
  const r = runBacktest(cfg(bars, () => (fired ? null : ((fired = true), { side: "buy", referencePrice: 100, stopDistance: 2, barTime: 0, reason: "t" }))));
  assert.equal(r.pass, false);
  assert.equal(r.winRateTarget.target, 90);
  assert.equal(r.winRateTarget.met, true); // 1/1 = 100%, which shows why win rate alone isn't the bar
});
