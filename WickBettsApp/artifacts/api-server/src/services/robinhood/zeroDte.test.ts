import { test } from "node:test";
import assert from "node:assert/strict";
import { nyMinutes, orbSignal, pickStrike, runStudy, sessionBars, simulateDay, stats, zeroDtePrice, type Bar5 } from "./zeroDte.js";

// 2026-03-10 09:30 ET = 13:30 UTC (EDT).
const OPEN = Date.UTC(2026, 2, 10, 13, 30);

function day(path: (i: number) => number, start = OPEN): Bar5[] {
  const out: Bar5[] = [];
  for (let i = 0; i < 78; i++) {
    const o = path(i);
    const c = path(i + 1);
    out.push({ t: start + i * 300_000, o, h: Math.max(o, c) + 1, l: Math.min(o, c) - 1, c });
  }
  return out;
}

test("NY clock and session bars", () => {
  assert.equal(nyMinutes(OPEN), 9 * 60 + 30);
  assert.equal(sessionBars(day(() => 6000)).length, 78);
});

test("0DTE premium shrinks with time and distance; strike picker respects the cap", () => {
  const near = zeroDtePrice("call", 6000, 6020, 240, 0.18);
  const later = zeroDtePrice("call", 6000, 6020, 60, 0.18);
  assert.ok(near > later && later >= 0);
  const p = pickStrike("call", 6000, 240, 0.18, 2.0)!;
  assert.ok(p.premium <= 2.0 && p.premium >= 0.1);
  assert.ok(p.strike > 6000, "a ≤$2 SPX call with 4h left is out of the money");
  // A tighter cap pushes the strike further out.
  assert.ok(pickStrike("call", 6000, 240, 0.18, 0.75)!.strike >= p.strike);
});

test("ORB signal: first close above the opening range", () => {
  const bars = sessionBars(day((i) => (i < 3 ? 6000 : 6000 + (i - 2) * 2)));
  const s = orbSignal(bars)!;
  assert.equal(s.side, "call");
  assert.ok(s.closeMin >= 9 * 60 + 45);
  assert.equal(orbSignal(sessionBars(day(() => 6000))), null, "flat day: no breakout");
  // No entry before 9:55: the first breakout candle counted closes at 9:55 or later.
  const late = orbSignal(bars, 13 * 60, 15, 9 * 60 + 55)!;
  assert.ok(late.closeMin >= 9 * 60 + 55);
  assert.ok(late.closeMin > s.closeMin);
  // A breakout that fades back into the range by 9:55 gives no signal then.
  const fade = sessionBars(day((i) => (i === 4 ? 6050 : 6000)));
  assert.ok(orbSignal(fade));
  assert.equal(orbSignal(fade, 13 * 60, 15, 9 * 60 + 55), null);
});

test("trend day hits the target; reversal day hits the stop", () => {
  const up = simulateDay(day((i) => (i < 3 ? 6000 : 6000 + (i - 2) * 3)), 16)!;
  assert.equal(up.side, "call");
  assert.equal(up.reason, "target");
  assert.ok(up.entry <= 2.0 && up.pnlPct > 90);
  const fake = simulateDay(day((i) => (i < 3 ? 6000 : i < 6 ? 6000 + (i - 2) * 3 : 6009 - (i - 6) * 3)), 16)!;
  assert.equal(fake.reason, "stop");
  assert.ok(fake.pnlPct <= -49);
});

test("study stats and verdict", () => {
  const s = stats([
    { date: "a", side: "call", entryMin: 600, strike: 1, entry: 1, exit: 2, exitMin: 700, reason: "target", pnlPct: 100, pnlUsd: 100 },
    { date: "b", side: "put", entryMin: 600, strike: 1, entry: 1, exit: 0.5, exitMin: 700, reason: "stop", pnlPct: -50, pnlUsd: -50 },
  ]);
  assert.equal(s.winRate, 0.5);
  assert.equal(s.expectancyUsd, 25);
  assert.equal(s.profitFactor, 2);
  assert.equal(s.maxDrawdownUsd, 50);
  const st = runStudy([{ date: "2026-03-10", bars: day((i) => (i < 3 ? 6000 : 6000 + (i - 2) * 3)), vix: 16 }]);
  assert.equal(st.base.trades, 1);
  assert.match(st.verdict, /too few/);
  assert.ok(Object.keys(st.byCap).length === 5);
});
