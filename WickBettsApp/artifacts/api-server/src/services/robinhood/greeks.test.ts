import { test } from "node:test";
import assert from "node:assert/strict";
import { blackScholes, cdf, exitAdvice, impliedVol, project, ruleCheck, type Candidate, type Thesis } from "./greeks.js";

const near = (a: number, b: number, tol: number) => assert.ok(Math.abs(a - b) <= tol, `${a} vs ${b}`);

test("normal CDF and textbook Black-Scholes", () => {
  near(cdf(0), 0.5, 1e-7);
  near(cdf(1.96), 0.975, 1e-4);
  // Hull: S=42, K=40, r=10%, σ=20%, T=0.5 → call 4.76, put 0.81
  near(blackScholes({ type: "call", s: 42, k: 40, t: 0.5, iv: 0.2, r: 0.1 }).price, 4.76, 0.01);
  near(blackScholes({ type: "put", s: 42, k: 40, t: 0.5, iv: 0.2, r: 0.1 }).price, 0.81, 0.01);
});

test("put-call parity, Greeks signs, IV round-trip", () => {
  const c = blackScholes({ type: "call", s: 100, k: 105, t: 30 / 365, iv: 0.3, r: 0.04 });
  const p = blackScholes({ type: "put", s: 100, k: 105, t: 30 / 365, iv: 0.3, r: 0.04 });
  near(c.price - p.price, 100 - 105 * Math.exp(-0.04 * 30 / 365), 1e-6);
  assert.ok(c.delta > 0 && p.delta < 0 && c.theta < 0 && c.gamma > 0 && c.vega > 0);
  near(impliedVol("call", c.price, 100, 105, 30 / 365, 0.04)!, 0.3, 1e-4);
});

const th: Thesis = { direction: "bull", spot: 500, target: 515, stop: 492, horizonDays: 5, probability: 0.55 };
const cand: Candidate = { symbol: "QQQ", type: "call", strike: 505, dte: 30, premium: 0, iv: 0.2, bid: 0, ask: 0, openInterest: 5000, expiration: "2027-01-08" };

test("projection: time decay grid, breakeven, expected return", () => {
  const prem = blackScholes({ type: "call", s: 500, k: 505, t: 30 / 365, iv: 0.2 }).price;
  const pr = project({ ...cand, premium: prem }, th);
  assert.equal(pr.rows.length, 31);
  // Flat price: value decays every day; at expiry an OTM call is worth 0.
  assert.ok(pr.rows[1]!.flat < pr.rows[0]!.flat);
  assert.equal(pr.rows[30]!.flat, 0);
  assert.ok(pr.pnlAtTargetPct > 50 && pr.pnlAtStopPct < 0 && pr.pnlFlatPct < 0);
  near(pr.expectedPct, 0.55 * pr.pnlAtTargetPct + 0.45 * pr.pnlAtStopPct, 1e-9);
  near(pr.breakevenAtExpiryMovePct, ((505 + prem - 500) / 500) * 100, 1e-9);
  assert.ok(pr.thetaPctPerDay > 0 && pr.thetaPctPerDay < 5);
  assert.ok(pr.decayAccelDay !== null && pr.decayAccelDay > 7 && pr.decayAccelDay < 30);
});

test("rules: passes a liquid 30-DTE ~0.4-delta call, rejects wide spreads and short DTE", () => {
  const prem = blackScholes({ type: "call", s: 500, k: 505, t: 30 / 365, iv: 0.2 }).price;
  const c = { ...cand, premium: prem, bid: prem * 0.98, ask: prem * 1.02 };
  assert.equal(ruleCheck(c, project(c, th), th), null);
  const wide = { ...c, bid: prem * 0.8, ask: prem * 1.2 };
  assert.match(ruleCheck(wide, project(wide, th), th)!, /spread/);
  const short = { ...c, dte: 5 };
  assert.match(ruleCheck(short, project(short, th), th)!, /DTE/);
});

test("exit advice", () => {
  assert.match(exitAdvice({ entry: 2, mark: 3.3, dte: 20, thetaPctPerDay: 1, horizonPassed: false })!, /take profit/);
  assert.match(exitAdvice({ entry: 2, mark: 0.9, dte: 20, thetaPctPerDay: 1, horizonPassed: false })!, /stop/);
  assert.match(exitAdvice({ entry: 2, mark: 2.1, dte: 8, thetaPctPerDay: 3, horizonPassed: false })!, /time stop/);
  assert.equal(exitAdvice({ entry: 2, mark: 2.2, dte: 25, thetaPctPerDay: 1, horizonPassed: false }), null);
});
