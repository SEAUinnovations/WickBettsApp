import { test } from "node:test";
import assert from "node:assert/strict";
import { breakeven, buyerPremiumCheck, buyerProbProfit, entryTicket, payoffAtExpiry, probItm, realizedVol } from "./optionsMath.js";

// The guide's example: XYZ $100, IV 30%, 35 days, zero rates.
const S = 100, IV = 0.3, T = 35 / 365;
const pct = (x: number) => Math.round(x * 100);

test("the guide's strike table: exact P(ITM) = N(−d2) and seller P(profit)", () => {
  const rows: Array<[number, number, number, number]> = [
    // strike, premium, P(ITM), seller P(profit)
    [100, 3.7, 52, 64],
    [95, 1.65, 31, 76],
    [90, 0.56, 14, 88],
    [85, 0.14, 4, 96],
  ];
  for (const [k, prem, itm, sellerWin] of rows) {
    assert.equal(pct(probItm("put", S, k, IV, T)), itm, `P(ITM) ${k}`);
    assert.equal(pct(1 - buyerProbProfit("put", S, k, prem, IV, T)), sellerWin, `seller P(profit) ${k}`);
  }
});

test("breakeven and payoffs: short 95 put for $1.65", () => {
  assert.equal(breakeven("put", 95, 1.65), 93.35);
  assert.equal(payoffAtExpiry("seller", "put", 95, 1.65, 100), 165);
  assert.ok(Math.abs(payoffAtExpiry("seller", "put", 95, 1.65, 85) - -835) < 1e-9);
  assert.ok(Math.abs(payoffAtExpiry("buyer", "put", 95, 1.65, 85) - 835) < 1e-9);
  assert.equal(breakeven("call", 105, 2), 107);
});

test("buyers skip rich premium, not the normal 4.2-point VRP", () => {
  assert.equal(buyerPremiumCheck(0.193, 0.151).ok, true); // VIX vs realized, 1990–2018
  const rich = buyerPremiumCheck(0.6, 0.35);
  assert.equal(rich.ok, false);
  assert.match(rich.reason, /premium too rich/);
  assert.equal(buyerPremiumCheck(0.25, 0.1).ok, false);
  assert.equal(buyerPremiumCheck(null, 0.2).ok, true);
});

test("entry ticket: what you pay is the most you can lose", () => {
  const t = entryTicket({ type: "put", spot: S, strike: 95, premium: 1.65, iv: IV, years: T, qty: 2 });
  assert.equal(t.paid, 330);
  assert.equal(t.maxLoss, 330);
  assert.equal(t.breakeven, 93.35);
  assert.equal(pct(t.pItm!), 31);
});

test("realized vol from closes", () => {
  const closes = Array.from({ length: 21 }, (_, i) => 100 * Math.exp(0.01 * (i % 2 ? 1 : -1)));
  const rv = realizedVol(closes, 252)!;
  assert.ok(rv > 0.3 && rv < 0.35, String(rv)); // ±1% alternating ≈ 2% moves → ~32% annualized
});

import { atmValue, breakEvenWinRate, contractsFor, creditSpread, expectedMove, expectedValue, ironCondor, ivRank, kellyBet, kellyFraction, recoveryGain } from "./optionsMath.js";

test("pages 3–6: EV, break-even win rate, theta curve, IV rank, expected move", () => {
  assert.equal(Math.round(expectedValue(0.8, 165, 700)), -8);
  assert.equal(Math.round(expectedValue(0.8, 165, 500)), 32);
  assert.equal(Number((breakEvenWinRate(165, 700) * 100).toFixed(1)), 80.9);
  assert.equal(atmValue(100, 0.3, 35).toFixed(2), "3.72");
  for (const [d, v] of [[90, 5.96], [45, 4.21], [30, 3.44], [21, 2.88], [7, 1.66]] as const) assert.equal(atmValue(100, 0.3, d).toFixed(2), v.toFixed(2), `${d} days`);
  assert.equal(ivRank(0.3, 0.18, 0.48)!.toFixed(2), "0.40");
  assert.equal(expectedMove(100, 0.3, 35).toFixed(2), "9.29");
});

test("credit spread, iron condor, sizing, drawdown recovery", () => {
  const cs = creditSpread("put", 95, 90, 1.09);
  assert.equal(Math.round(cs.maxLoss), 391);
  assert.equal(cs.breakeven, 93.91);
  assert.equal(cs.riskToReward.toFixed(1), "3.6");
  assert.equal((cs.breakEvenWinRate * 100).toFixed(1), "78.2");
  const ic = ironCondor({ short: 95, long: 90, credit: 1.09 }, { short: 105, long: 110, credit: 1.04 });
  assert.equal(Math.round(ic.credit), 213);
  assert.equal(Math.round(ic.maxLoss), 287);
  assert.deepEqual(ic.breakevens.map((x) => x.toFixed(2)), ["92.87", "107.13"]);
  assert.equal(contractsFor(25_000, 2, 391), 1);
  assert.equal(recoveryGain(0.5), 1);
  assert.equal((recoveryGain(0.1) * 100).toFixed(1), "11.1");
  assert.equal(recoveryGain(0.75), 3);
});

test("Kelly: the guide's table, and a fragile edge gets no bet", () => {
  const b = [109, 391] as const;
  assert.equal(kellyFraction(0.78, ...b), 0); // −0.9% → no bet
  assert.equal((kellyFraction(0.8, ...b) * 100).toFixed(1), "8.3");
  assert.equal((kellyFraction(0.82, ...b) * 100).toFixed(1), "17.4");
  assert.equal((kellyFraction(0.85, ...b) * 100).toFixed(1), "31.2");
  // 80%: two points worse is 78% (no bet), so the edge is too fragile to bet.
  assert.equal(kellyBet(0.8, ...b).f, 0);
  assert.ok(kellyBet(0.85, ...b).f > 0 && kellyBet(0.85, ...b).f < kellyFraction(0.85, ...b));
});

import { edgeIsProven, remainingRatio, streakProb, winRateRange } from "./optionsMath.js";
import { wallConfluence } from "./walls.js";

test("pages 7–8: losing streaks, take-profit ratio, win-rate ranges", () => {
  for (const [k, p] of [[3, 47.4], [4, 11.8], [5, 2.4], [6, 0.5]] as const) assert.equal((streakProb(k, 100, 0.2) * 100).toFixed(1), p.toFixed(1), `${k} in a row`);
  assert.equal(remainingRatio(500, 109).toFixed(2), "0.28");
  assert.equal(remainingRatio(500, 54.5).toFixed(2), "0.12");
  for (const [n, se, lo, hi] of [[25, 8.0, 64, 96], [50, 5.7, 69, 91], [100, 4.0, 72, 88], [400, 2.0, 76, 84]] as const) {
    const r = winRateRange(0.8, n);
    assert.equal((r.se * 100).toFixed(1), se.toFixed(1));
    assert.equal(Math.round(r.low * 100), lo);
    assert.equal(Math.round(r.high * 100), hi);
  }
  // 80% over 100 trades can't yet prove an edge over the spread's 78.2% break-even; 400 trades can.
  assert.equal(edgeIsProven(0.8, 100, 0.782), false);
  assert.equal(edgeIsProven(0.8, 400, 0.6), true);
});

test("put / call walls: a wall between price and the target blocks; clear road with a wall behind backs it", () => {
  const chain = (big: number, oiBig: number) => new Map([[95, 800], [97, 900], [100, 1000], [102, 900], [105, 1000], [big, oiBig]]);
  const callOi = chain(103, 9000); // call wall 103
  const putOi = chain(96, 8000); // put wall 96
  const blocked = wallConfluence("call", 100, 104, callOi, putOi);
  assert.equal(blocked.ok, false);
  assert.match(blocked.reason, /call wall at 103/);
  const clear = wallConfluence("call", 100, 102.5, callOi, putOi);
  assert.equal(clear.ok, true);
  assert.equal(clear.tag, true);
  assert.equal(wallConfluence("put", 100, 95, callOi, putOi).ok, false); // put wall 96 above the 95 target
  assert.equal(wallConfluence("put", 100, 97, callOi, putOi).ok, true);
  // Flat chain: no wall stands out, no block.
  const flat = new Map([[95, 1000], [97, 1000], [100, 1000], [103, 1000], [105, 1000]]);
  assert.equal(wallConfluence("call", 100, 104, flat, flat).tag, null);
  assert.equal(wallConfluence("call", 100, 104, new Map(), new Map()).reason, "no open-interest data");
});
