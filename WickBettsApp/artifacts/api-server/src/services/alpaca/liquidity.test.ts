import { test } from "node:test";
import assert from "node:assert/strict";
import { liquidityLevels, planStrike, roundStep, swingPoints, touchProb, type LBar } from "./liquidity.js";

// 2026-04-14 (prior day) and 2026-04-15 (today), 09:30 ET = 13:30 UTC.
const D0 = Date.UTC(2026, 3, 14, 13, 30);
const D1 = Date.UTC(2026, 3, 15, 13, 30);
const bar = (t: number, c: number, h = c + 0.1, l = c - 0.1): LBar => ({ t, o: c, h, l, c });

/** Prior day ranges 100–102 (high 102.40); today a swing high at 101.20 twice (equal highs), now 100.50. */
function tape(): LBar[] {
  const out: LBar[] = [];
  for (let i = 0; i < 78; i++) out.push(bar(D0 + i * 300_000, 101 + Math.sin(i / 6), 101 + Math.sin(i / 6) + 0.15 + (i === 40 ? 1 : 0), 101 + Math.sin(i / 6) - 0.15));
  const path = [100.2, 100.5, 100.9, 101.05, 100.7, 100.4, 100.6, 100.95, 101.05, 100.8, 100.5, 100.3, 100.45, 100.5];
  path.forEach((c, i) => out.push(bar(D1 + i * 300_000, c, c + 0.15, c - 0.15)));
  return out;
}

test("swing points and round numbers", () => {
  const sw = swingPoints(tape().slice(78));
  assert.equal(sw.highs.length, 2); // the two 101.20 highs
  assert.equal(sw.highs[0]!.h.toFixed(2), "101.20");
  assert.equal(roundStep(100.5), 1);
  assert.equal(roundStep(520), 5);
});

test("liquidity above: equal highs + round number pool, prior-day high", () => {
  const lv = liquidityLevels(tape(), 100.5, "call");
  // 101.00 round and the 101.20 equal highs are within 0.15%? No (0.2%), so separate pools; nearest first.
  assert.equal(lv[0]!.price.toFixed(2), "101.00");
  const eq = lv.find((l) => l.kinds.includes("swing"))!;
  assert.equal(eq.price.toFixed(2), "101.20");
  assert.ok(eq.touches >= 2, "equal highs stack");
  assert.ok(lv.some((l) => l.kinds.includes("prior-day high") && l.price > 102));
});

test("touch probability grows with time and shrinks with distance", () => {
  const near = touchProb(0.5, 0.0015, 36);
  const far = touchProb(2, 0.0015, 36);
  assert.ok(near > 0.5 && near < 0.65, String(near)); // 0.5% away, 0.15% per 5 minutes, 3 hours: ~58%
  assert.ok(far < 0.25, String(far));
  assert.ok(touchProb(0.5, 0.0015, 6) < near);
});

test("plan: strike between price and the high-probability target; stop at the last swing low", () => {
  const strikes = [99, 99.5, 100, 100.5, 101, 101.5, 102];
  const p = planStrike({ history: tape(), spot: 100.5, side: "call", strikes, minutesLeft: 240 });
  assert.ok(!("skip" in p), JSON.stringify(p));
  if ("skip" in p) return;
  assert.ok(p.target > 100.5 && p.target < 102);
  assert.ok(p.strike >= 100.5 && p.strike < p.target, `strike ${p.strike} target ${p.target}`);
  assert.ok(p.prob >= 0.55);
  assert.ok(p.stop < 100.5, `stop ${p.stop}`);
  assert.match(p.reason, /aiming at resistance/);
  // Two minutes left: nothing is a high-probability reach → skip.
  const late = planStrike({ history: tape(), spot: 100.5, side: "call", strikes, minutesLeft: 5 });
  assert.ok("skip" in late);
  // No affordable strike between price and target.
  assert.ok("skip" in planStrike({ history: tape(), spot: 100.5, side: "call", strikes: [103, 104], minutesLeft: 240 }));
});
