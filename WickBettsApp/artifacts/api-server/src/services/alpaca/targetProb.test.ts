import { test } from "node:test";
import assert from "node:assert/strict";
import { firstPassage, moveForGain, normCdf, projectOverTime, targetProbability } from "./targetProb.js";

test("normal CDF", () => {
  assert.equal(normCdf(0).toFixed(4), "0.5000");
  assert.equal(normCdf(1.96).toFixed(3), "0.975");
  assert.equal(normCdf(-1.96).toFixed(3), "0.025");
});

test("first passage: no drift = reflection principle; drift moves it the right way", () => {
  // μ = 0: P = 2·(1 − Φ(a/(σ√T))).
  const a = 0.005, s = 0.0015, T = 36;
  assert.equal(firstPassage(a, 0, s, T).toFixed(4), (2 * (1 - normCdf(a / (s * Math.sqrt(T))))).toFixed(4));
  assert.ok(firstPassage(a, 0.0002, s, T) > firstPassage(a, 0, s, T));
  assert.ok(firstPassage(a, -0.0002, s, T) < firstPassage(a, 0, s, T));
  assert.equal(firstPassage(0, 0, s, T), 1);
  assert.ok(firstPassage(a, 0, s, 1000) > firstPassage(a, 0, s, 10)); // more time, likelier
  // A huge favorable drift can't overflow.
  assert.ok(firstPassage(0.01, 0.01, 0.0001, 10) <= 1);
});

test("the tape moves the probability: flow, close, volume, open interest", () => {
  const base = { spot: 100, target: 100.6, side: "call" as const, sigma5m: 0.0015, minutesLeft: 180 };
  const none = targetProbability({ ...base, evidence: { flow: 0, close: 0, rvol: 1 } });
  const bullish = targetProbability({ ...base, evidence: { flow: 0.7, close: 0.8, rvol: 2 } });
  const bearish = targetProbability({ ...base, evidence: { flow: -0.7, close: -0.5, rvol: 2 } });
  const thinBull = targetProbability({ ...base, evidence: { flow: 0.7, close: 0.8, rvol: 0.5 } });
  const magnet = targetProbability({ ...base, evidence: { flow: 0, close: 0, rvol: 1, oiRank: 1 } });
  assert.ok(bullish.pTarget > none.pTarget && none.pTarget > bearish.pTarget);
  assert.ok(thinBull.pTarget < bullish.pTarget, "volume amplifies the flow");
  assert.ok(magnet.pTarget > none.pTarget, "heavy OI at the level pulls");
  assert.match(bullish.explain, /P\(target\) \d+%/);
  // A put reads the same tape the other way.
  const put = targetProbability({ ...base, side: "put", target: 99.4, evidence: { flow: 0.7, close: 0.8, rvol: 2 } });
  assert.ok(put.pTarget < none.pTarget);
});

test("Greeks: the stock move the option needs for its take-profit, then P(TP) and EV", () => {
  // Δ 0.5, no Γ, no Θ: +50% on a $1 premium needs a $1 move.
  assert.equal(moveForGain(0.5, null, 0.5, 0), 1);
  // Γ helps: less move needed.
  assert.ok(moveForGain(0.5, 0.2, 0.5, 0)! < 1);
  // Θ hurts: more move needed.
  assert.ok(moveForGain(0.5, null, 0.5, 0.2)! > 1);
  assert.equal(moveForGain(0.005, null, 0.5, 0), null); // no delta, no answer
  const base = { spot: 100, target: 101.5, side: "call" as const, sigma5m: 0.0015, minutesLeft: 240, evidence: { flow: 0.3, close: 0.6, rvol: 1.4 }, tpPct: 50, slPct: 40 };
  const atm = targetProbability({ ...base, option: { premium: 1.2, delta: 0.52, gamma: 0.15, theta: -0.6, iv: 0.3 } });
  const otm = targetProbability({ ...base, option: { premium: 0.3, delta: 0.18, gamma: 0.1, theta: -0.35, iv: 0.3 } });
  assert.ok(atm.pOption !== null && otm.pOption !== null);
  // Each strike gets its own required move and odds; EV = P·TP − (1−P)·SL decides between them.
  assert.ok(atm.moveForTp! > 1 && otm.moveForTp! > 1);
  assert.equal(atm.evPct!.toFixed(6), (atm.pOption! * 50 - (1 - atm.pOption!) * 40).toFixed(6));
  assert.match(atm.explain, /option TP needs .* → P\(TP\) \d+%, EV/);
  // IV feeds σ.
  assert.ok(atm.sigma > 0.0015);
});

test("projection over time: odds build with time, P&L follows the tape", () => {
  const base = { side: "call" as const, spot: 100, now: 1.0, entry: 1.0, tpPrice: 1.5, stopPrice: 0.6, qty: 1, delta: 0.5, gamma: 0.15, theta: -0.4, iv: 0.3, sigma5m: 0.0015, minutesLeft: 240 };
  const up = projectOverTime({ ...base, evidence: { flow: 0.7, close: 0.8, rvol: 2 } });
  const down = projectOverTime({ ...base, evidence: { flow: -0.7, close: -0.8, rvol: 2 } });
  assert.equal(up.points.length, 8);
  assert.equal(up.points.at(-1)!.min, 240);
  // Odds of the take-profit grow with time.
  assert.ok(up.points.at(-1)!.pTp > up.points[0]!.pTp);
  // A buying tape beats a selling tape for a call.
  assert.ok(up.points.at(-1)!.expPnlUsd > down.points.at(-1)!.expPnlUsd);
  assert.ok(down.points.at(-1)!.pStop > up.points.at(-1)!.pStop);
  for (const p of up.points) assert.ok(p.pTp + p.pStop <= 1 + 1e-9);
  // Already past the take-profit price: P(TP) = 1.
  assert.equal(projectOverTime({ ...base, now: 1.6, evidence: { flow: 0, close: 0, rvol: 1 } }).points[0]!.pTp, 1);
});
