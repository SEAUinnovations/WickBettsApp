import { test } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_SMC_PARAMS,
  evaluateSmcConfluence,
  findFvgs,
  rsi,
  smcParamsFrom,
  srZones,
  swingPivots,
  type Bar,
} from "./strategy.js";

const T = 900_000;

function smcLongScenario(): Bar[] {
  const bars: Bar[] = [];
  let t = 0;
  const push = (o: number, h: number, l: number, c: number) => bars.push({ t: (t++) * T, o, h, l, c });
  // early highs near 110 (future resistance), then decline to range
  for (let k = 0; k < 3; k++) { push(113, 115, 112.5, 113.5); push(113.5, 114, 111, 111.5); push(111.5, 112, 110, 110.5); push(110.5, 113, 110.2, 112.8); push(112.8, 115.1, 112.5, 114.5); push(114.5, 114.6, 112, 112.2); }
  // range 100–102 with repeated swing lows at ~100
  let p = 112;
  for (const c of [110, 108, 106, 104, 102.5]) { push(p, p + 0.2, c - 0.2, c); p = c; }
  for (let k = 0; k < 6; k++) {
    for (const c of [101.8, 101.4, 101.1, 100.9, 101.3, 101.8, 102.1, 101.9]) { const o = p; push(o, Math.max(o, c) + 0.2, Math.min(o, c) - 0.2, c); p = c; }
  }
  // impulse up leaving a bullish FVG around 101–102.5
  push(p, 101.0, 100.2, 100.8);           // c1 high 101.0
  push(100.8, 104.0, 100.7, 103.8);       // c2
  push(103.8, 105.2, 102.6, 105.0);       // c3 low 102.6 → gap [101.0, 102.6]
  push(105.0, 105.4, 104.2, 104.4);
  // pullback toward the gap
  push(104.4, 104.5, 103.4, 103.5);
  push(103.5, 103.6, 102.9, 103.0);
  push(103.0, 103.1, 102.7, 102.8);
  // retest: dips into gap, closes up
  push(102.8, 103.6, 101.8, 103.4);
  return bars;
}

const params = { ...DEFAULT_SMC_PARAMS, trendPeriod: 0, pivotStrength: 2, fvgLookback: 15, rsiPullback: 55 };

/** Mirror a scenario around a price so longs become shorts. */
function mirror(bars: Bar[], around = 200): Bar[] {
  return bars.map((b) => ({ t: b.t, o: around - b.o, h: around - b.l, l: around - b.h, c: around - b.c }));
}

test("rsi: all gains → 100, all losses → 0, flat → 50", () => {
  assert.equal(rsi([1, 2, 3, 4, 5, 6], 3).at(-1), 100);
  assert.equal(rsi([6, 5, 4, 3, 2, 1], 3).at(-1), 0);
  assert.equal(rsi([5, 5, 5, 5, 5], 3).at(-1), 50);
});

test("swing pivots need confirmation on both sides (no lookahead)", () => {
  const closes = [1, 2, 3, 5, 3, 2, 1, 2, 4];
  const bars: Bar[] = closes.map((c, i) => ({ t: i, o: c, h: c, l: c, c }));
  const piv = swingPivots(bars, 2);
  assert.deepEqual(piv.filter((p) => p.kind === "high").map((p) => p.index), [3]);
  assert.deepEqual(piv.filter((p) => p.kind === "low").map((p) => p.index), [6]);
  // the last 2 bars can never be pivots
  assert.ok(piv.every((p) => p.index <= bars.length - 3));
});

test("srZones clusters nearby swing points and counts touches", () => {
  const zones = srZones(
    [
      { index: 1, price: 100, kind: "low" },
      { index: 5, price: 100.3, kind: "low" },
      { index: 9, price: 100.1, kind: "high" },
      { index: 12, price: 105, kind: "high" },
    ],
    0.5,
  );
  assert.equal(zones.length, 2);
  assert.equal(zones[0].touches, 3);
  assert.equal(zones[0].low, 100);
  assert.equal(zones[1].touches, 1);
});

test("findFvgs detects bull and bear gaps and marks fills", () => {
  const b = (o: number, h: number, l: number, c: number, t: number): Bar => ({ t, o, h, l, c });
  const bars = [b(10, 10.5, 9.5, 10.4, 0), b(10.4, 12, 10.3, 11.9, 1), b(11.9, 12.5, 11, 12.4, 2)];
  const gaps = findFvgs(bars, 0.1);
  assert.equal(gaps.length, 1);
  assert.deepEqual([gaps[0].kind, gaps[0].low, gaps[0].high, gaps[0].filled], ["bull", 10.5, 11, false]);
  const filled = findFvgs([...bars, b(12.4, 12.5, 10.4, 10.6, 3)], 0.1);
  assert.equal(filled[0].filled, true);
  const bear = findFvgs(mirror(bars, 20), 0.1);
  assert.equal(bear[0].kind, "bear");
});

test("confluence long: FVG retest on support with RSI turn and room to resistance", () => {
  const bars = smcLongScenario();
  const idea = evaluateSmcConfluence(bars, params);
  assert.ok(idea, "expected a long");
  assert.equal(idea.side, "buy");
  assert.ok(idea.stopDistance > 0);
  assert.ok(idea.targetDistance! >= idea.stopDistance * params.minRewardRisk);
  assert.match(idea.reason, /FVG/);
});

test("confluence fires only on the retest bar, never earlier", () => {
  const bars = smcLongScenario();
  for (let n = 40; n < bars.length; n++) assert.equal(evaluateSmcConfluence(bars.slice(0, n), params), null, `fired at ${n}`);
});

test("confluence short is the mirror image", () => {
  const idea = evaluateSmcConfluence(mirror(smcLongScenario()), params);
  assert.equal(idea?.side, "sell");
});

test("skips when the next resistance is too close for the minimum reward:risk", () => {
  assert.equal(evaluateSmcConfluence(smcLongScenario(), { ...params, minRewardRisk: 3 }), null);
});

test("direction and trend filters block the long", () => {
  const bars = smcLongScenario();
  assert.equal(evaluateSmcConfluence(bars, { ...params, direction: "short" }), null);
  // a 50-EMA still sits above price after the long decline from 115
  assert.equal(evaluateSmcConfluence(bars, { ...params, trendPeriod: 50 }), null);
});

test("smcParamsFrom merges valid values over defaults and ignores junk", () => {
  const p = smcParamsFrom({ rsiPeriod: "21", minRewardRisk: 2, pivotStrength: "abc" }, "long");
  assert.equal(p.rsiPeriod, 21);
  assert.equal(p.minRewardRisk, 2);
  assert.equal(p.pivotStrength, DEFAULT_SMC_PARAMS.pivotStrength);
  assert.equal(p.direction, "long");
});
