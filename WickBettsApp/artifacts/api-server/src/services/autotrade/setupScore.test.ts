import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_WEIGHTS, EDGE_K, edgeEngage, edgeScore, edgeTags, learnedWeights } from "./setupScore.js";
import type { VBar } from "./volume.js";

const M5 = 300_000;
/** A steady uptrend with pullbacks; closes near the highs on rising volume (buyers in control). */
function bullTrend(n = 200, withVolume = true): VBar[] {
  const out: VBar[] = [];
  let p = 100;
  for (let k = 0; k < n; k++) {
    const swing = Math.sin(k / 6) * 0.35;
    const o = p;
    p += 0.06 + swing * 0.2;
    const up = p >= o;
    const h = Math.max(o, p) + (up ? 0.03 : 0.12);
    const l = Math.min(o, p) - (up ? 0.12 : 0.03);
    out.push({ t: k * M5, o, h, l, c: p, ...(withVolume ? { v: (up ? 1300 : 700) + (k === n - 1 ? 1500 : 0) } : {}) });
  }
  return out;
}

test("a clean uptrend with buyers in control scores well for a long and badly for a short", () => {
  const bars = bullTrend();
  const long = edgeScore(bars, "buy", { baseWinRate: 0.45, rr: 2 });
  const short = edgeScore(bars, "sell", { baseWinRate: 0.45, rr: 2 });
  assert.ok(long.e > 0.2, `long edge ${long.e}`);
  assert.ok(short.e < -0.2, `short edge ${short.e}`);
  assert.ok(long.parts.pa! > 0 && long.parts.of! > 0, JSON.stringify(long.parts));
  assert.ok(long.p > 0.45 && short.p < 0.45);
  assert.match(long.note, /price action .* order flow .* volume .* win odds, EV/);
});

test("the probability and expected-value equations", () => {
  const r = edgeScore(bullTrend(), "buy", { baseWinRate: 0.45, rr: 2 });
  const expectP = 1 / (1 + Math.exp(-(Math.log(0.45 / 0.55) + EDGE_K * r.e)));
  assert.ok(Math.abs(r.p - expectP) < 1e-12);
  assert.ok(Math.abs(r.ev - (r.p * 2 - (1 - r.p))) < 1e-12);
  // Base win rate is clamped to 15–85%.
  const lo = edgeScore(bullTrend(), "buy", { baseWinRate: 0.01, rr: 2 });
  assert.ok(lo.p >= 1 / (1 + Math.exp(-(Math.log(0.15 / 0.85) - EDGE_K))) - 1e-12);
});

test("no volume data: order flow and volume drop out and price action carries the score", () => {
  const r = edgeScore(bullTrend(200, false), "buy");
  assert.equal(r.parts.of, null);
  assert.equal(r.parts.vol, null);
  assert.ok(r.parts.pa !== null);
  assert.ok(Math.abs(r.e - Math.max(-1, Math.min(1, r.parts.pa!))) < 1e-12);
});

test("too little history: neutral, never a crash", () => {
  const r = edgeScore(bullTrend(20), "buy");
  assert.equal(r.parts.pa, null);
  assert.deepEqual(edgeTags(bullTrend(20, false), "buy"), { edge: null, pa: null });
});

test("lanes learn their weights from what their backtest proved", () => {
  const stat = (edgeR: number, n = 20) => ({ with: { n, winRate: 0.5, avgR: 0.3 }, against: { n: 10, winRate: 0.3, avgR: 0 }, edgeR }) as never;
  assert.deepEqual(learnedWeights(null), DEFAULT_WEIGHTS);
  // Order flow proved +0.30R: its weight doubles; volume proved nothing useful: it drops.
  const w = learnedWeights({ flow: stat(0.3), volume: stat(-0.1) });
  assert.ok(w.of > DEFAULT_WEIGHTS.of && w.vol < DEFAULT_WEIGHTS.vol);
  assert.ok(Math.abs(w.pa + w.of + w.vol + w.cp + w.ai - 1) < 1e-12);
  // Too few trades on the split: the default holds.
  assert.deepEqual(learnedWeights({ flow: stat(0.3, 5) }), DEFAULT_WEIGHTS);
});

test("engage only above the bar, with the reason", () => {
  const r = edgeScore(bullTrend(), "buy", { baseWinRate: 0.45, rr: 2 });
  assert.equal(edgeEngage(r, { minE: 0, minEV: 0 }).ok, true);
  const no = edgeEngage(r, { minE: 0.99, minEV: 0 });
  assert.equal(no.ok, false);
  assert.match((no as { reason: string }).reason, /setup edge too weak/);
  const s = edgeScore(bullTrend(), "sell", { baseWinRate: 0.45, rr: 2 });
  assert.match((edgeEngage(s, { minE: -1, minEV: 0.3 }) as { reason: string }).reason, /expected value too low/);
});

test("the chart-pattern part: with the pattern lifts the edge, against it lowers it", () => {
  const bars = bullTrend();
  const plain = edgeScore(bars, "buy");
  const withP = edgeScore(bars, "buy", { pattern: { side: "buy", p: 0.73 } });
  const against = edgeScore(bars, "buy", { pattern: { side: "sell", p: 0.73 } });
  assert.equal(plain.parts.cp, null);
  assert.ok(Math.abs(withP.parts.cp! - 0.92) < 1e-9);
  assert.ok(withP.e > plain.e && against.e < plain.e);
  assert.match(withP.note, /chart pattern \+0\.92/);
  // A coin-flip pattern adds nothing either way.
  assert.equal(edgeScore(bars, "buy", { pattern: { side: "sell", p: 0.5 } }).parts.cp, -0);
});

// ── Dec 17 review: setup styles, flat volume, edge sets size instead of blocking ──
import { EDGE_HARD_FLOOR, edgeDecision, flatVolume, styleForPlaybook } from "./setupScore.js";

test("playbook styles", () => {
  assert.equal(styleForPlaybook("reversal_15m"), "reversion");
  assert.equal(styleForPlaybook("sweep_5m"), "reversion");
  assert.equal(styleForPlaybook("sma_entry_5m"), "pullback");
  assert.equal(styleForPlaybook("pullback_15m"), "pullback");
  assert.equal(styleForPlaybook("orb_15m"), "momentum");
  assert.equal(styleForPlaybook(null), "momentum");
});

test("flat volume is detected", () => {
  const flat = Array.from({ length: 40 }, (_, i) => ({ t: i, o: 1, h: 1, l: 1, c: 1, v: 100 }));
  const real = flat.map((b, i) => ({ ...b, v: 50 + (i % 7) * 30 }));
  assert.equal(flatVolume(flat), true);
  assert.equal(flatVolume(real), false);
});

test("edge decision: EV decides, the edge only blocks when clearly against, and sets the size", () => {
  const read = (e: number, ev: number) => ({ e, ev, p: 0.5, parts: { pa: null, of: null, vol: null, cp: null, ai: null }, pa: { candles: null, structure: null, trend: null, room: null }, weights: { pa: 0.4, of: 0.25, vol: 0.2, cp: 0.15, ai: 0.15 }, note: "" });
  const g = { minE: 0.25, minEV: 0.15 };
  const full = edgeDecision(read(0.3, 0.5), g);
  assert.ok(full.ok && full.scale === 1);
  const mid = edgeDecision(read(-0.025, 0.4), g);
  assert.ok(mid.ok && Math.abs(mid.scale - 0.75) < 1e-9);
  const floor = edgeDecision(read(EDGE_HARD_FLOOR, 0.4), g);
  assert.ok(floor.ok && Math.abs(floor.scale - 0.5) < 1e-9);
  assert.equal(edgeDecision(read(-0.31, 0.4), g).ok, false);
  assert.equal(edgeDecision(read(0.5, 0.1), g).ok, false);
});

test("EV pays a win what the lane's wins really make, after costs", async () => {
  const { COST_R, edgeScore, lanePayoff } = await import("./setupScore.js");
  // 50% wins at +0.2R a trade: wins average 1.4R, not the 3R target.
  assert.ok(Math.abs(lanePayoff({ trades: 60, winRate: 0.5, avgR: 0.2 }, 3)! - 1.4) < 1e-9);
  // Never more than the target; unknown without a backtest.
  assert.equal(lanePayoff({ trades: 60, winRate: 0.2, avgR: 0.5 }, 2), 2);
  assert.equal(lanePayoff({ winRate: 0.5 }, 2), null);
  assert.equal(lanePayoff(null, 2), null);
  // Losing real trades pull it down as they add up.
  const real = (n: number) => lanePayoff({ trades: 60, winRate: 0.5, avgR: 0.2, record: { n, avgR: -0.4 } }, 3)!;
  assert.ok(real(30) < real(10) && real(10) < 1.4);
  // With no edge either way, the EV is the lane's own average less costs.
  const at = (o: object) => edgeScore([], "buy", { baseWinRate: 0.5, rr: 3, ...o }).ev;
  assert.ok(Math.abs(at({}) - 1) < 1e-9);
  assert.ok(Math.abs(at({ payoffR: 1.4, costR: COST_R }) - 0.1) < 1e-9);
  // A lane whose backtest loses no longer looks good because its target is far away.
  assert.ok(at({ payoffR: lanePayoff({ trades: 60, winRate: 0.5, avgR: -0.1 }, 3), costR: COST_R }) < 0);
});
