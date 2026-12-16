import { test } from "node:test";
import assert from "node:assert/strict";
import type { Bar } from "./strategy.js";
import { htfMsFor, htfTrend, htfTrendGate, htfTrendTimeline, rollUpClosed } from "./htfTrend.js";
import { runBacktest } from "./backtest.js";

const H = 3_600_000;
const T0 = Date.UTC(2026, 10, 2);

/** Hourly bars through the knots (piecewise linear closes, small wiggle, wicks). */
function hourly(knots: Array<[number, number]>, n: number, wick = 1.5): Bar[] {
  const out: Bar[] = [];
  let prev = knots[0]![1];
  for (let i = 0; i < n; i++) {
    const k = knots.findIndex(([x]) => x >= i);
    const [x1, y1] = knots[Math.max(0, k - 1)]!;
    const [x2, y2] = knots[k < 0 ? knots.length - 1 : k]!;
    const c = (x2 === x1 ? y2 : y1 + ((y2 - y1) * (i - x1)) / (x2 - x1)) + Math.sin(i * 1.3) * 1.2;
    out.push({ t: T0 + i * H, o: prev, h: Math.max(prev, c) + wick, l: Math.min(prev, c) - wick, c });
    prev = c;
  }
  return out;
}

// Gold, Dec 15–16 shape: a sell-off from ~3740, a bounce that fails, lower highs
// stepping down under a falling 20 EMA, each rally rejected at it.
const goldDown = hourly([[0, 3740], [25, 3745], [40, 3680], [55, 3712], [70, 3672], [82, 3700], [95, 3675], [104, 3694], [110, 3683]], 111);

test("lower highs under a falling 20 that keeps rejecting price: downtrend, no longs", () => {
  const t = htfTrend(goldDown, "1H");
  assert.equal(t.dir, "down", t.note);
  assert.ok(t.lowerHighs || t.rejectedAgo !== null);
  const g = htfTrendGate(t, "buy");
  assert.equal(g.ok, false);
  assert.match(g.reason, /^No longs against the trend: 1H downtrend: under a falling 20 EMA/);
  assert.equal(htfTrendGate(t, "sell").ok, true);
});

test("the mirror: higher lows over a rising 20 → no shorts", () => {
  const up = goldDown.map((b) => ({ t: b.t, o: 7400 - b.o, h: 7400 - b.l, l: 7400 - b.h, c: 7400 - b.c }));
  const t = htfTrend(up, "1H");
  assert.equal(t.dir, "up", t.note);
  assert.equal(htfTrendGate(t, "sell").ok, false);
  assert.equal(htfTrendGate(t, "buy").ok, true);
});

test("a flat range has no trend and blocks nothing", () => {
  const flat = hourly([[0, 100], [110, 100]], 111, 0.3);
  const t = htfTrend(flat, "1H");
  assert.equal(t.dir, null, t.note);
  assert.equal(htfTrendGate(t, "buy").ok, true);
  assert.equal(htfTrendGate(t, "sell").ok, true);
});

test("too little history: no read (and no block)", () => {
  assert.equal(htfTrend(goldDown.slice(0, 20)).dir, null);
});

test("trend timeframe: 1H for intraday lanes, 4H for 1H / 4H lanes", () => {
  assert.equal(htfMsFor(5 * 60_000), H);
  assert.equal(htfMsFor(15 * 60_000), H);
  assert.equal(htfMsFor(H), 4 * H);
});

test("rollUpClosed only keeps buckets that have closed", () => {
  const m15: Bar[] = Array.from({ length: 10 }, (_, i) => ({ t: T0 + i * 15 * 60_000, o: i, h: i + 1, l: i - 1, c: i + 0.5 }));
  const out = rollUpClosed(m15, H, T0 + 10 * 15 * 60_000);
  assert.equal(out.length, 2);
  assert.deepEqual(out[0], { t: T0, o: 0, h: 4, l: -1, c: 3.5 });
});

test("backtest timeline: no lookahead (an unfinished hour never counts)", () => {
  const m15 = goldDown.flatMap((b) => [0, 1, 2, 3].map((q) => ({ t: b.t + q * 15 * 60_000, o: b.o, h: b.h, l: b.l, c: b.c })));
  const at = htfTrendTimeline(m15, 15 * 60_000);
  const end = goldDown.at(-1)!.t + H;
  assert.equal(at(end)!.dir, htfTrend(goldDown.slice(-160), "1H").dir);
  // Half-way through the last hour: the read is the one from the hour before.
  assert.deepEqual(at(end - 30 * 60_000), htfTrend(goldDown.slice(0, -1).slice(-160), "1H"));
  assert.equal(at(T0 + 10 * H), null); // not enough history yet
});

test("backtests skip longs against the 1H downtrend (the learning pipeline grades with the rule)", () => {
  const m15 = goldDown.flatMap((b) => [0, 1, 2, 3].map((q) => ({ t: b.t + q * 15 * 60_000, o: b.o, h: b.h, l: b.l, c: b.c })));
  const cfg = {
    bars: m15,
    tfMs: 15 * 60_000,
    // Always wants to buy (a "reversal" lane that ignores the trend).
    evaluate: (w: Bar[]) => ({ side: "buy" as const, stopDistance: 5, reason: "morning star", barTime: w.at(-1)!.t }),
    warmup: 200,
    window: 50,
    rewardRiskRatio: 1.5,
    rules: { riskPerTradePct: 1, maxDailyLossPct: 50, maxOpenPositions: 1, maxTradesPerDay: 50, maxLotsPerOrder: 100, sessionStartUtc: "00:00", sessionEndUtc: "00:00" },
    trades247: true,
    startEquity: 10_000,
    contractSize: 100,
    quoteToAccount: 1,
    spread: 0,
    commissionPerLot: 0,
    oosFraction: 0,
  };
  const withRule = runBacktest(cfg as any);
  const without = runBacktest({ ...cfg, noHtfTrend: true } as any);
  assert.ok(without.trades.length > withRule.trades.length, `${without.trades.length} vs ${withRule.trades.length}`);
  assert.ok((withRule.blocked["Long against the higher-timeframe downtrend"] ?? 0) > 0, JSON.stringify(withRule.blocked));
});
