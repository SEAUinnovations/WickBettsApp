import { test } from "node:test";
import assert from "node:assert/strict";
import { projectTakeProfit, spotForValue, touchProb } from "./projection.js";
import { zeroDtePrice } from "../robinhood/zeroDte.js";

test("projection: theta decay when flat, rising spot needed for the target as time passes", () => {
  const price = zeroDtePrice("call", 600, 602, 16 * 60 - 10 * 60, 0.18);
  const p = projectTakeProfit({ type: "call", strike: 602, spot: 600, price, entry: price, nowMin: 10 * 60, timeStopMin: 15 * 60 + 30, tpPct: 100, slPct: 50 });
  assert.ok(Math.abs(p.iv - 0.18) < 0.01, `iv ${p.iv}`);
  assert.ok(p.flatAtTimeStop < price, "flat price decays");
  const first = p.points[0]!.spotForTarget!;
  const last = p.points[p.points.length - 1]!.spotForTarget!;
  assert.ok(last > first, "needs a bigger move later");
  assert.ok(p.reachProb > 0 && p.reachProb < 1);
  assert.ok(spotForValue("call", p.target, 602, 15 * 60 + 30, p.iv)! > 602);
});

test("touch probability: closer and more time = likelier", () => {
  assert.ok(touchProb(600, 601, 0.2, 1 / 252) > touchProb(600, 605, 0.2, 1 / 252));
  assert.ok(touchProb(600, 603, 0.2, 2 / 252) > touchProb(600, 603, 0.2, 0.5 / 252));
  assert.ok(touchProb(600, 600, 0.2, 1 / 252) > 0.999);
});
