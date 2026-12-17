import { test } from "node:test";
import assert from "node:assert/strict";
import { AGGRESSIVE_GATE, RISK_PROFILES, laneQualifies, pickGatedLanes } from "./riskProfile.js";
import { confluenceGate } from "./confluence.js";

const strong = { trades: 80, winRate: 0.62, avgR: 0.35, profitFactor: 1.9, recentAvgR: 0.2, recentTrades: 9, score: 0.3 };

test("aggressive trades the best lanes only (backtest gauge)", () => {
  assert.deepEqual(laneQualifies("active", strong, AGGRESSIVE_GATE), { ok: true, via: "backtest" });
  const no = (stage: string, s: object) => { const r = laneQualifies(stage, { ...strong, ...s }, AGGRESSIVE_GATE); assert.equal(r.ok, false); return (r as { reason: string }).reason; };
  assert.match(no("probation", {}), /probation lane/);
  assert.match(no("retired", {}), /retired lane/);
  // 45% is enough; 44% isn't.
  assert.equal(laneQualifies("active", { ...strong, winRate: 0.45 }, AGGRESSIVE_GATE).ok, true);
  assert.match(no("active", { winRate: 0.44 }), /44% wins at \+0\.35R a trade \(needs 45%, or 20% at \+0\.50R\)/);
  // Big payoff: few winners that pay for the rest.
  assert.deepEqual(laneQualifies("active", { ...strong, winRate: 0.25, avgR: 0.6 }, AGGRESSIVE_GATE), { ok: true, via: "backtest" });
  assert.equal(laneQualifies("active", { ...strong, winRate: 0.25, avgR: 0.45 }, AGGRESSIVE_GATE).ok, false);
  assert.equal(laneQualifies("active", { ...strong, winRate: 0.18, avgR: 0.9 }, AGGRESSIVE_GATE).ok, false);
  assert.match(no("active", { profitFactor: 1.2 }), /profit factor/);
  assert.match(no("active", { avgR: 0.1 }), /R a trade/);
  assert.match(no("active", { trades: 25 }), /25 backtest trades/);
  assert.match(no("active", { recentAvgR: -0.3 }), /last 30 days/);
  // Too few recent trades to judge the last 30 days: not held against it.
  assert.deepEqual(laneQualifies("active", { ...strong, recentAvgR: -0.5, recentTrades: 2 }, AGGRESSIVE_GATE), { ok: true, via: "backtest" });
  assert.equal(laneQualifies("active", null, AGGRESSIVE_GATE).ok, false);
});

test("the real record (bot + hand trades) is a second gauge, and a veto", () => {
  const rec = (n: number, winRate: number, avgR: number, hand = 0) => ({ n, winRate, avgR, hand });
  // A lane still learning, with a weak backtest, gets in on a strong real record.
  const learning = { trades: 12, winRate: 0.4, avgR: 0.05, profitFactor: 1.1 };
  assert.deepEqual(laneQualifies("learning", { ...learning, record: rec(10, 0.6, 0.5, 6) }, AGGRESSIVE_GATE), { ok: true, via: "record" });
  // The owner's style on real trades: 23% wins, but each trade nets +0.7R.
  assert.deepEqual(laneQualifies("learning", { ...learning, record: rec(26, 0.23, 0.7, 26) }, AGGRESSIVE_GATE), { ok: true, via: "record" });
  // Too few real trades: it doesn't count yet, and the reason says so.
  const r1 = laneQualifies("learning", { ...learning, record: rec(5, 0.8, 1.0, 5) }, AGGRESSIVE_GATE);
  assert.equal(r1.ok, false);
  assert.match((r1 as { reason: string }).reason, /5 real trades \(5 by hand\).*counts from 8/);
  // A losing record keeps out even a lane whose backtest qualifies.
  const r2 = laneQualifies("active", { ...strong, record: rec(12, 0.3, -0.2) }, AGGRESSIVE_GATE);
  assert.equal(r2.ok, false);
  assert.match((r2 as { reason: string }).reason, /real record loses/);
  // Benched / retired lanes never get in, whatever the record.
  assert.equal(laneQualifies("retired", { ...learning, record: rec(20, 0.7, 0.8) }, AGGRESSIVE_GATE).ok, false);
});

test("a strong record lifts a lane above a slightly better backtest on the same market", () => {
  const a = { id: "a", symbol: "XAUUSD", stage: "active", stats: { ...strong, score: 0.3 } };
  const b = { id: "b", symbol: "XAUUSD", stage: "active", stats: { ...strong, score: 0.28, record: { n: 20, winRate: 0.6, avgR: 0.6, hand: 9 } } };
  const { on } = pickGatedLanes([a, b], AGGRESSIVE_GATE);
  assert.deepEqual([...on], ["b"]);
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

test("aggressive: live never trades probation lanes (demo tests them), trend must agree, full context only", () => {
  const p = RISK_PROFILES.aggressive;
  assert.deepEqual(p.probation, { demo: 0.5, live: 0 });
  assert.equal(p.requireFullContext, true);
  assert.ok(p.laneGate);
  // SMA stack against the trade blocks it even before SMA has proven an edge on the lane.
  const r = confluenceGate(null, { sma: false }, { alwaysRequire: p.alwaysRequire });
  assert.equal(r.ok, false);
  assert.equal(confluenceGate(null, { sma: true }, { alwaysRequire: p.alwaysRequire }).ok, true);
  // The other profiles are unchanged by the gate.
  for (const k of ["low", "moderate", "high"] as const) assert.equal(RISK_PROFILES[k].laneGate, undefined);
});

test("starter size: with-trend 1:2 lanes with an edge that miss the aggressive gate", async () => {
  const { starterQualifies, laneQualifies, AGGRESSIVE_GATE } = await import("./riskProfile.js");
  // EURUSD on Dec 17: profit factor 1.47 missed aggressive's 1.5, but the edge is real.
  const eur = { trades: 60, winRate: 0.42, avgR: 0.18, profitFactor: 1.47 };
  assert.equal(laneQualifies("active", eur, AGGRESSIVE_GATE).ok, false);
  assert.equal(starterQualifies("pullback_5m", "active", eur).ok, true);
  // Probation lanes may start small too.
  assert.equal(starterQualifies("pullback_15m", "probation", eur).ok, true);
  // Trend playbooks only: reversals and scalps never get starter size.
  assert.equal(starterQualifies("reversal_5m", "active", eur).ok, false);
  assert.equal(starterQualifies("scalp_5m", "active", eur).ok, false);
  // Still needs an edge, a sample and a stage that trades.
  assert.equal(starterQualifies("pullback_5m", "learning", eur).ok, false);
  assert.equal(starterQualifies("pullback_5m", "active", { ...eur, trades: 12 }).ok, false);
  assert.equal(starterQualifies("pullback_5m", "active", { ...eur, avgR: -0.02 }).ok, false);
  assert.equal(starterQualifies("pullback_5m", "active", { ...eur, profitFactor: 1.05 }).ok, false);
  // A losing real record keeps it out.
  const losing = { ...eur, record: { n: 10, winRate: 0.3, avgR: -0.2, hand: 0 } };
  const r = starterQualifies("ema_15m", "active", losing);
  assert.equal(r.ok, false);
  assert.match((r as { reason: string }).reason, /real record loses/);
});
