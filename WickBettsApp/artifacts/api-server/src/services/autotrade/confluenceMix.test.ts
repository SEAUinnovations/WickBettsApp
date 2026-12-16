import { test } from "node:test";
import assert from "node:assert/strict";
import { bestMix, mixGate, type Tags } from "./confluence.js";
import { gradeLane, riskScaleFor, type SimTrade } from "./pipeline.js";
import { RISK_PROFILES, RISK_PROFILE_KEYS } from "./riskProfile.js";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 16);

/** n trades over time; r depends on the tags (deterministic). */
function lane(n: number, rOf: (tags: Tags, i: number) => number, tagsOf: (i: number) => Tags): SimTrade[] {
  return Array.from({ length: n }, (_, i) => {
    const tags = tagsOf(i);
    return { t: NOW - (n - i) * DAY / 2, side: "buy" as const, r: rOf(tags, i), outcome: "target" as const, bars: 5, tags };
  });
}

// Flow and session each help a little alone; together they're strong. Everything else is noise.
const tagsOf = (i: number): Tags => ({ flow: i % 2 === 0, session: i % 3 !== 0, sma: i % 5 < 3, volume: i % 7 < 4 });
const rOf = (t: Tags, i: number) => (t.flow && t.session ? 1.2 : i % 2 ? -1 : 0.8);

test("finds a combination that beats the lane alone, on trades it never saw", () => {
  const trades = lane(300, rOf, tagsOf);
  const mix = bestMix(trades)!;
  assert.ok(mix, "a mix");
  assert.ok(mix.keys.includes("flow") && mix.keys.includes("session"), mix.keys.join("+"));
  assert.ok(mix.avgR > mix.baseAvgR + 0.15);
  assert.ok(mix.test.avgR > mix.test.baseAvgR && mix.test.avgR > 0);
});

test("a combination that only fit the past is thrown out", () => {
  // Works in the first 70% of the trades, loses in the last 30%.
  const overfit = (t: Tags, i: number) => (t.flow && t.session ? (i < 210 ? 1.2 : -1) : i % 2 ? -1 : 0.8);
  assert.equal(bestMix(lane(300, overfit, tagsOf)), null);
});

test("no tags, no mix; too few trades, no mix", () => {
  assert.equal(bestMix([{ t: 1, r: 1 }]), null);
  assert.equal(bestMix(lane(20, rOf, tagsOf)), null);
});

test("a mixed lane is graded on its mixed trades, with the lane alone kept for comparison", () => {
  const trades = lane(300, rOf, tagsOf);
  const s = gradeLane(trades, NOW);
  assert.ok(s.mix, "graded as mixed");
  assert.equal(s.trades, s.mix!.n);
  assert.equal(s.mix!.base.trades, 300);
  assert.ok(s.avgR > s.mix!.base.avgR);
});

test("live: a mixed lane only enters when every confluence in the mix agrees", () => {
  const mix = bestMix(lane(300, rOf, tagsOf))!;
  assert.equal(mixGate(mix, { flow: true, session: true }).ok, mix.keys.every((k) => k === "flow" || k === "session"));
  const g = mixGate(mix, { flow: true, session: false });
  assert.equal(g.ok, false);
  assert.match(g.reason, /^Mixed lane waits for/);
  assert.equal(mixGate(null, {}).ok, true);
});

test("demo and live follow the same rules: only proven lanes trade, on every profile", () => {
  for (const k of RISK_PROFILE_KEYS) {
    const p = RISK_PROFILES[k].probation;
    assert.equal(p.demo, p.live, k);
    assert.equal(riskScaleFor("probation", "demo", p), 0, k);
    assert.equal(riskScaleFor("probation", "live", p), 0, k);
    assert.equal(riskScaleFor("active", "demo", p), riskScaleFor("active", "live", p), k);
  }
});
