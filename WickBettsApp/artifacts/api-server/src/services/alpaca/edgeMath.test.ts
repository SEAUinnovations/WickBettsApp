import { test } from "node:test";
import assert from "node:assert/strict";
import { brierScore, calibrate, calibrated, costGate, laneKelly, effectiveN, familyFalsePositive, kelly, kellyContracts, netEdgePct, recordT, roundTripCostPct, yearsToSignificance } from "./edgeMath.js";

const near = (a: number, b: number, eps = 0.005) => assert.ok(Math.abs(a - b) < eps, `${a} ≉ ${b}`);

test("07 costs: the guide's 1.90 / 2.10 call loses 0.20 round trip", () => {
  near(roundTripCostPct(1.9, 2.1), (0.2 / 2.1) * 100);
  // Edge 0.15 from the 2.00 mid is 7.5% of the mid, less than the 10% the spread costs: no edge.
  assert.ok(0.15 / 2 * 100 - roundTripCostPct(1.9, 2.1) < 0);
  // Fees count both ways ($0.65 a side on a $1 contract = 1.3%).
  near(roundTripCostPct(1, 1, 0.65), 1.3);
  assert.equal(roundTripCostPct(0, 0), 100);
  // A 50% chance at +100% / −50% is +25% before costs, +15% after a 10% spread.
  near(netEdgePct(0.5, 100, 50, 10), 15);
});

test("05 calibration: the guide's two traders", () => {
  // Both right 60% of the time; one says 90%, one says 60%.
  const hits = (p: number) => Array.from({ length: 10 }, (_, i) => ({ p, hit: i < 6 }));
  near(brierScore(hits(0.9))!, 0.33);
  near(brierScore(hits(0.6))!, 0.24);
  assert.equal(brierScore([]), null);
  // Too few forecasts: the model is used as is.
  assert.equal(calibrate(hits(0.9)).ratio, 1);
  // Twenty 90% calls that hit 60%: the record scales them down to 60%.
  const c = calibrate([...hits(0.9), ...hits(0.9)]);
  assert.ok(c.trusted);
  near(c.ratio, 0.6 / 0.9);
  near(calibrated(0.9, c), 0.6);
  assert.match(c.verdict, /worse than a coin flip/);
});

test("06 sample size: N_eff, multiple testing, t ≈ SR·√T", () => {
  near(effectiveN(10, 0.6), 1.5625);
  near(effectiveN(10, 0), 10);
  near(familyFalsePositive(0.05, 20), 0.64, 0.01);
  near(yearsToSignificance(1), 4);
  near(yearsToSignificance(0.5), 16);
  // Two trades on one day count as one observation.
  const r = recordT([
    { date: "d1", r: 1 }, { date: "d1", r: 1 },
    { date: "d2", r: 1 }, { date: "d3", r: -1 }, { date: "d4", r: 1.5 },
  ]);
  assert.equal(r.days, 4);
  assert.ok(r.t > 0 && r.t < 2);
  assert.equal(recordT([{ date: "d1", r: 1 }]).t, 0);
});

test("08 sizing: the guide's Kelly example", () => {
  near(kelly(0.45, 1.5), 0.083);
  // If the true probability is 40%, the edge is zero and the right size is nothing.
  near(kelly(0.4, 1.5), 0);
  assert.equal(kelly(0.9, 0), 0);
  // $10,000 at half Kelly (4.2%) is $417: two $2.00 contracts.
  const k = kellyContracts({ p: 0.45, b: 1.5, equity: 10_000, premium: 2 });
  near(k.stake, 0.0417);
  assert.equal(k.contracts, 2);
  // $1,000 can't afford one: the exact size is a fraction of a contract.
  const small = kellyContracts({ p: 0.45, b: 1.5, equity: 1000, premium: 2 });
  assert.equal(small.contracts, 0);
  assert.ok(small.exact > 0 && small.exact < 1);
  assert.equal(kellyContracts({ p: 0.9, b: 3, equity: 1e6, premium: 1 }).contracts, 5);
});

test("entry gate: the edge must survive the spread, with probabilities scaled by the record", () => {
  const lane = { tpPct: 100, slPct: 50 };
  // 40% × 100 − 60% × 50 = +10%; a 1.00 / 1.05 quote costs ~4.8%: still an edge.
  const ok = costGate({ bid: 1, ask: 1.05 }, 0.4, lane, undefined);
  assert.ok(ok.ok);
  near(ok.features.netEvPct as number, 10 - (0.05 / 1.05) * 100, 0.01);
  // A 0.80 / 1.05 quote costs ~24%: the same call is no longer an edge.
  const wide = costGate({ bid: 0.8, ask: 1.05 }, 0.4, lane, undefined);
  assert.equal(wide.ok, false);
  assert.match(wide.reason!, /no edge after costs/);
  // An overconfident record (hit 2/3 of what was called) turns +10% into −3%.
  const scaled = costGate({ bid: 1.05, ask: 1.05 }, 0.4, lane, { ratio: 2 / 3, trusted: true });
  assert.equal(scaled.ok, false);
  assert.match(scaled.reason!, /scaled by the record/);
  // No probability: the round trip may not eat half the target.
  assert.ok(costGate({ bid: 2.8, ask: 3 }, null, { tpPct: 60, slPct: 40 }, undefined).ok);
  assert.equal(costGate({ bid: 0.05, ask: 0.15 }, null, { tpPct: 60, slPct: 40 }, undefined).ok, false);
  assert.ok(costGate(undefined, 0.5, lane, undefined).ok);
});

test("lane Kelly: from the record, backtest worth 10 trades", () => {
  const st = (winRate: number, expectancyR: number, trades: number) => ({ trades, winRate, expectancyR, expectancyUsd: 0, profitFactor: 1, maxDrawdownUsd: 0, weeks: 1, winningWeeks: 1, totalUsd: 0, consistency: 0, score: 0 });
  // 45% wins at +0.125R: b = (0.125 + 0.55) / 0.45 = 1.5, the guide's example: f* 8.3%.
  const k = laneKelly({ backtest: { stats: st(0.45, 0.125, 40) }, paper: null }, { tpPct: 100, slPct: 50 }, 2, 10_000)!;
  near(k.b, 1.5);
  near(k.full, 0.083);
  assert.equal(k.contracts, 2);
  // A losing paper record outweighs a good backtest once it has more trades: no edge, no size.
  const bad = laneKelly({ backtest: { stats: st(0.45, 0.125, 40) }, paper: st(0.3, -0.4, 30) }, { tpPct: 100, slPct: 50 }, 2, 10_000)!;
  assert.equal(bad.full, 0);
  assert.equal(laneKelly({ backtest: null, paper: null }, { tpPct: 100, slPct: 50 }, 2, 10_000), null);
});
