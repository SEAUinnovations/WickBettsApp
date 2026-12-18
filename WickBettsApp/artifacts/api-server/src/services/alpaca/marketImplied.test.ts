import { test } from "node:test";
import assert from "node:assert/strict";
import { butterflyProb, distributionEdge, edgeIntegral, impliedAbove, impliedCurve, modelAbove, tooRich } from "./marketImplied.js";
import { normCdf } from "./optionsMath.js";

const near = (a: number, b: number, eps = 0.01) => assert.ok(Math.abs(a - b) < eps, `${a} ≉ ${b}`);

/** Black–Scholes, zero rates. */
function bs(type: "call" | "put", s: number, k: number, sigma: number, t: number): number {
  const d1 = (Math.log(s / k) + 0.5 * sigma * sigma * t) / (sigma * Math.sqrt(t));
  const d2 = d1 - sigma * Math.sqrt(t);
  return type === "call" ? s * normCdf(d1) - k * normCdf(d2) : k * normCdf(-d2) - s * normCdf(-d1);
}
const chainAt = (type: "call" | "put", sigma: number, t = 30 / 365, spot = 100) =>
  Array.from({ length: 31 }, (_, i) => 85 + i).map((k) => {
    const mid = bs(type, spot, k, sigma, t);
    return { strike: k, bid: Math.max(0.01, mid - 0.02), ask: mid + 0.02, mid };
  });

test("page 1: the guide's butterfly puts about 22% on a finish near 100", () => {
  near(butterflyProb(6.63, 3.59, 1.63, 5), 0.216, 0.001);
});

test("page 3: the guide's 105 call is worth 3.00 to you, 1.75 to the market: edge 1.25", () => {
  const e = edgeIntegral([
    { payoff: 0, p: 0.2, q: 0.3 },
    { payoff: 0, p: 0.4, q: 0.45 },
    { payoff: 5, p: 0.3, q: 0.2 },
    { payoff: 15, p: 0.1, q: 0.05 },
  ]);
  near(e.model, 3);
  near(e.market, 1.75);
  near(e.edge, 1.25);
});

test("the chain's curve recovers the distribution it was priced with", () => {
  const t = 30 / 365;
  for (const type of ["call", "put"] as const) {
    const c = impliedCurve(chainAt(type, 0.25, t), type)!;
    for (const k of [92, 100, 108]) near(impliedAbove(c, k), modelAbove(100, k, 0.25, t), 0.02);
    // Never increasing, whatever the quotes.
    for (let i = 1; i < c.above.length; i++) assert.ok(c.above[i]! <= c.above[i - 1]!);
  }
  assert.equal(impliedCurve(chainAt("call", 0.25).slice(0, 3), "call"), null);
});

test("edge across the distribution: zero at the same vol, negative when the market prices more", () => {
  const t = 30 / 365;
  const ask = bs("call", 100, 102, 0.25, t);
  const fair = distributionEdge({ quotes: chainAt("call", 0.25, t), side: "call", strike: 102, ask, spot: 100, sigma: 0.25, years: t, target: 105 })!;
  near(fair.edge, 0, 0.08);
  near(fair.qTarget!, fair.pTarget!, 0.02);
  assert.equal(tooRich(fair), null);
  // The market prices 40% vol, the stock is moving 15%: the buyer is paying for movement that isn't there.
  const richAsk = bs("call", 100, 102, 0.4, t);
  const rich = distributionEdge({ quotes: chainAt("call", 0.4, t), side: "call", strike: 102, ask: richAsk, spot: 100, sigma: 0.15, years: t, target: 105 })!;
  assert.ok(rich.edge < 0);
  assert.ok(rich.qTarget! > rich.pTarget!);
  assert.match(tooRich(rich)!, /assumes far more/);
  // Puts read the same way.
  const put = distributionEdge({ quotes: chainAt("put", 0.25, t), side: "put", strike: 98, ask: bs("put", 100, 98, 0.25, t), spot: 100, sigma: 0.25, years: t })!;
  near(put.edge, 0, 0.08);
});
