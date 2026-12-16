import { test } from "node:test";
import assert from "node:assert/strict";
import { AGGRESSIVE_GATE, RISK_PROFILES, laneQualifies, pickGatedLanes } from "./riskProfile.js";
import { confluenceGate } from "./confluence.js";

const strong = { trades: 80, winRate: 0.62, avgR: 0.35, profitFactor: 1.9, recentAvgR: 0.2, recentTrades: 9, score: 0.3 };

test("aggressive trades proven, high-probability lanes only", () => {
  assert.deepEqual(laneQualifies("active", strong, AGGRESSIVE_GATE), { ok: true });
  const no = (stage: string, s: object) => { const r = laneQualifies(stage, { ...strong, ...s }, AGGRESSIVE_GATE); assert.equal(r.ok, false); return (r as { reason: string }).reason; };
  assert.match(no("probation", {}), /active/);
  assert.match(no("active", { winRate: 0.48 }), /48% wins/);
  assert.match(no("active", { profitFactor: 1.2 }), /profit factor/);
  assert.match(no("active", { avgR: 0.1 }), /R a trade/);
  assert.match(no("active", { trades: 25 }), /25 backtest trades/);
  assert.match(no("active", { recentAvgR: -0.3 }), /last 30 days/);
  // Too few recent trades to judge the last 30 days: not held against it.
  assert.deepEqual(laneQualifies("active", { ...strong, recentAvgR: -0.5, recentTrades: 2 }, AGGRESSIVE_GATE), { ok: true });
  assert.equal(laneQualifies("active", null, AGGRESSIVE_GATE).ok, false);
});

test("the best lane per market, eight at most", () => {
  const lane = (id: string, symbol: string, score: number, extra: object = {}) => ({ id, symbol, stage: "active", stats: { ...strong, score, ...extra } });
  const lanes = [
    lane("x1", "XAUUSD", 0.4), lane("x2", "XAUUSD", 0.3),
    lane("weak", "EURUSD", 0.5, { winRate: 0.4 }),
    ...Array.from({ length: 9 }, (_, i) => lane(`m${i}`, `SYM${i}`, 0.2 + i * 0.01)),
  ];
  const { on, why } = pickGatedLanes(lanes, AGGRESSIVE_GATE);
  assert.equal(on.size, 8);
  assert.ok(on.has("x1"));
  assert.ok(!on.has("x2") && /better lane on XAUUSD/.test(why.get("x2")!));
  assert.ok(!on.has("weak") && /40% wins/.test(why.get("weak")!));
  // The lowest scores fall outside the top 8.
  assert.ok(!on.has("m0") && !on.has("m1") && /top 8/.test(why.get("m0")!));
});

test("aggressive: no probation lanes, trend must agree, full context only", () => {
  const p = RISK_PROFILES.aggressive;
  assert.deepEqual(p.probation, { demo: 0, live: 0 });
  assert.equal(p.requireFullContext, true);
  assert.ok(p.laneGate);
  // SMA stack against the trade blocks it even before SMA has proven an edge on the lane.
  const r = confluenceGate(null, { sma: false }, { alwaysRequire: p.alwaysRequire });
  assert.equal(r.ok, false);
  assert.equal(confluenceGate(null, { sma: true }, { alwaysRequire: p.alwaysRequire }).ok, true);
  // The other profiles are unchanged by the gate.
  for (const k of ["low", "moderate", "high"] as const) assert.equal(RISK_PROFILES[k].laneGate, undefined);
});
