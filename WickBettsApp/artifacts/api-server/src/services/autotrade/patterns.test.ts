import { test } from "node:test";
import assert from "node:assert/strict";
import { aggregate, detectThesis, ltfEntry, type Thesis } from "./patterns.js";
import type { Bar } from "./strategy.js";

const H = 3_600_000;
/** Bars that trace a path of closes, with small wicks. */
function path(points: number[], start = 0, tf = H): Bar[] {
  const bars: Bar[] = [];
  for (let i = 1; i < points.length; i++) {
    const o = points[i - 1]!;
    const c = points[i]!;
    bars.push({ t: start + (i - 1) * tf, o, h: Math.max(o, c) + 0.1, l: Math.min(o, c) - 0.1, c });
  }
  return bars;
}
/** Linear legs between anchor prices, `steps` bars each. */
function legs(anchors: number[], steps: number): number[] {
  const out = [anchors[0]!];
  for (let k = 1; k < anchors.length; k++) for (let s = 1; s <= steps; s++) out.push(anchors[k - 1]! + ((anchors[k]! - anchors[k - 1]!) * s) / steps);
  return out;
}

test("detects a confirmed double bottom with its measured move", () => {
  // drift, drop to 90, bounce to 100, retest 90, break above 100
  const bars = path(legs([105, 104, 105, 104, 105, 90, 100, 90.2, 101.5], 6));
  const th = detectThesis(bars, H);
  assert.ok(th, "thesis found");
  assert.equal(th!.side, "buy");
  assert.equal(th!.kind, "double_bottom");
  assert.ok(Math.abs(th!.target - (th!.neckline + (th!.neckline - th!.invalidation))) < 1e-9);
});

test("mirror finds a double top as a sell thesis", () => {
  const bars = path(legs([95, 96, 95, 96, 95, 110, 100, 109.8, 98.5], 6));
  const th = detectThesis(bars, H);
  assert.ok(th);
  assert.equal(th!.side, "sell");
  assert.equal(th!.kind, "double_top");
  assert.ok(th!.target < th!.neckline && th!.invalidation > th!.neckline);
});

test("no thesis on a straight trend", () => {
  assert.equal(detectThesis(path(legs([100, 160], 80)), H), null);
});

test("ltfEntry: 5m break of structure after a pullback that holds, needs 2R", () => {
  const M5 = 300_000;
  const th: Thesis = { kind: "double_bottom", side: "buy", confirmedAt: 0, expiresAt: 10 * 86_400_000, neckline: 100, invalidation: 90, target: 120 };
  // rally to 104, pull back to 101 (holds above 90), then break 104
  const closes = legs([100, 100.5, 100, 100.5, 104, 101, 104.3], 5);
  const bars = path(closes, M5, M5);
  // Walk forward: the signal must fire on the first close above the swing high.
  let fired: number | null = null;
  for (let n = 30; n <= bars.length; n++) {
    const idea = ltfEntry(th, bars.slice(0, n));
    if (idea) {
      fired = n;
      assert.equal(idea.side, "buy");
      assert.ok(idea.targetDistance! / idea.stopDistance >= 2);
      break;
    }
  }
  assert.ok(fired !== null, "entry fired");
  // Same setup but the target is too close for 2R: no trade.
  assert.equal(ltfEntry({ ...th, target: 105 }, bars.slice(0, fired!)), null);
});

test("aggregate builds 4H from 1H", () => {
  const bars = path(legs([1, 9], 8));
  const four = aggregate(bars, 4 * H);
  assert.equal(four.length, 2);
  assert.equal(four[0]!.o, bars[0]!.o);
  assert.equal(four[1]!.c, bars[7]!.c);
});
