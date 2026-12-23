import { test } from "node:test";
import assert from "node:assert/strict";
import { GRADING, PLAYBOOKS, gradeLane, pickPerSymbol, riskScaleFor, simulateLane, stageFor, type SimTrade } from "./pipeline.js";

const DAY = 86_400_000;
const NOW = 1_800_000_000_000;
const mk = (rs: number[], daysAgoStart = 60): SimTrade[] =>
  rs.map((r, i) => ({ t: NOW - (daysAgoStart - (i * daysAgoStart) / rs.length) * DAY, side: "buy", r, outcome: r > 0 ? "target" : "stop", bars: 5 }));

test("simulateLane: next-bar fill, stop checked before target, spread charged", async () => {
  const bars = Array.from({ length: 12 }, (_, i) => ({ t: i * 60_000, o: 100, h: 101, l: 99, c: 100 }));
  bars[3] = { t: 3 * 60_000, o: 100, h: 100.3, l: 99.5, c: 100 }; // stays under the break-even trigger (+0.4)
  bars[4] = { t: 4 * 60_000, o: 100, h: 102.5, l: 99.9, c: 102 }; // target hit
  bars[6] = { t: 6 * 60_000, o: 100, h: 102.5, l: 98.5, c: 100 }; // both: stop first
  let calls = 0;
  const evaluator = {
    warmup: 2,
    window: 10,
    evaluate: (w: typeof bars) => {
      calls++;
      const last = w[w.length - 1]!;
      return last.t === 2 * 60_000 || last.t === 5 * 60_000 ? { side: "buy" as const, referencePrice: 100, stopDistance: 1, targetDistance: 2, barTime: last.t, reason: "x" } : null;
    },
  };
  const trades = await simulateLane(bars, PLAYBOOKS[0]!, { spread: 0.2, evaluator });
  assert.equal(trades.length, 2);
  assert.equal(trades[0]!.outcome, "target");
  assert.equal(trades[0]!.r, Number(((102.1 - 100.1 - 0.1) / 1).toFixed(3)));
  assert.equal(trades[1]!.outcome, "stop");
  assert.ok(trades[1]!.r < -1);
  assert.ok(calls > 0);
});

test("gradeLane: shrinks small samples and weights recent trades", () => {
  const small = gradeLane(mk([2, 2, 2]), NOW);
  assert.ok(small.score < 1, "3 wins can't look like a 2R edge");
  const good = gradeLane(mk(Array.from({ length: 40 }, (_, i) => (i % 3 === 0 ? -1 : 1))), NOW);
  assert.equal(good.trades, 40);
  assert.ok(good.score > GRADING.activeScore);
  assert.ok(good.profitFactor! > 1.3);
});

test("stageFor walks learning → probation/active → benched", () => {
  assert.equal(stageFor(gradeLane(mk([1, 1, 1]), NOW)).stage, "learning");
  assert.equal(stageFor(gradeLane(mk(Array.from({ length: 40 }, (_, i) => (i % 3 === 0 ? -1 : 1))), NOW)).stage, "active");
  assert.equal(stageFor(gradeLane(mk(Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? -1 : 1.3))), NOW)).stage, "probation");
  assert.equal(stageFor(gradeLane(mk(Array.from({ length: 30 }, (_, i) => (i % 3 === 0 ? 1 : -1))), NOW)).stage, "benched");
  // Good history but losing lately → can't be active; still trades on probation (win rate ≥ 30%).
  const decay = [...mk(Array.from({ length: 30 }, () => 1), 120).map((t) => ({ ...t, t: t.t - 40 * DAY })), ...mk([-1, -1, -1, -1, -1, -1], 20)];
  assert.equal(stageFor(gradeLane(decay, NOW)).stage, "probation");
});

test("riskScaleFor and pickPerSymbol", () => {
  assert.equal(riskScaleFor("probation", "demo", { demo: 0.5, live: 0 }), 0.5); // demo tests, live never (Dec 16)
  assert.equal(riskScaleFor("probation", "live"), 0);
  assert.equal(riskScaleFor("active", "live"), 1);
  const lanes = [
    { symbol: "XAUUSD", stage: "active" as const, score: 0.2, environment: "demo" as const, id: "a" },
    { symbol: "XAUUSD", stage: "probation" as const, score: 0.3, environment: "demo" as const, id: "b" },
    { symbol: "NAS100", stage: "benched" as const, score: 0.5, environment: "demo" as const, id: "c" },
  ];
  // pickPerSymbol uses the default scales (no probation): the proven lane wins its symbol.
  assert.deepEqual([...pickPerSymbol(lanes)].map((l) => l.id), ["a"]);
});

test("stageFor benches a lane that loses on average even if recent trades won", () => {
  const trades = [...mk(Array.from({ length: 20 }, () => -1), 200).map((t) => ({ ...t, t: t.t - 100 * DAY })), ...mk([2, 2, 2, 2], 5)];
  assert.equal(stageFor(gradeLane(trades, NOW)).stage, "benched");
});

test("real trades: summary, and they bench a lane the backtest liked", async () => {
  const { realStats, applyRealResults } = await import("./pipeline.js");
  const losing = realStats(Array.from({ length: 8 }, (_, i) => ({ pnl: i < 2 ? 50 : -40, r: i < 2 ? 1.2 : -1 })), 9);
  assert.equal(losing.closed, 8);
  assert.equal(losing.taken, 9);
  assert.equal(losing.wins, 2);
  assert.equal(applyRealResults({ stage: "probation", why: "x" }, losing).stage, "benched");
  // Too few real trades: the backtest decides.
  assert.equal(applyRealResults({ stage: "probation", why: "x" }, realStats([{ pnl: -40, r: -1 }], 1)).stage, "probation");
});

test("win rate alone doesn't bench a lane that makes money; bleeding after costs does", () => {
  // 1 win of +2.2R for every 2 losses of −1R: 33% wins, +0.07R avg → probation.
  const ok = gradeLane(mk(Array.from({ length: 30 }, (_, i) => (i % 3 === 0 ? 2.2 : -1))), NOW);
  assert.equal(stageFor(ok).stage, "probation");
  // 29% wins at +3R: +0.16R a trade → not benched (owner, Dec 16: judged on expectancy).
  const low = gradeLane(mk(Array.from({ length: 31 }, (_, i) => (i < 9 ? 3 : -1))), NOW);
  assert.notEqual(stageFor(low).stage, "benched");
  // 29% wins at +2R: −0.13R a trade → benched.
  const lowLoss = gradeLane(mk(Array.from({ length: 31 }, (_, i) => (i < 9 ? 2 : -1))), NOW);
  assert.equal(stageFor(lowLoss).stage, "benched");
  // 33% wins but −0.33R avg → benched (floor −0.2R).
  const bleed = gradeLane(mk(Array.from({ length: 30 }, (_, i) => (i % 3 === 0 ? 1 : -1))), NOW);
  assert.equal(stageFor(bleed).stage, "benched");
});

test("settled and profitable lanes are promoted to active; unprofitable or benched are not", async () => {
  const { promoteSettled } = await import("./pipeline.js");
  const base = { trades: 40, wins: 18, winRate: 0.45, avgR: 0.2, profitFactor: 1.4, score: 0.1, weight: 30, recentAvgR: 0.1, recentTrades: 6, maxDrawdownR: 3, lastTradeAt: 0 };
  const prob = { stage: "probation" as const, why: "x" };
  assert.equal(promoteSettled(prob, base, true, null).stage, "active");
  assert.match(promoteSettled(prob, base, true, null).why, /settled and profitable/);
  assert.equal(promoteSettled(prob, base, false, null).stage, "probation", "not settled");
  assert.equal(promoteSettled(prob, { ...base, avgR: -0.05 }, true, null).stage, "probation", "not profitable");
  assert.equal(promoteSettled(prob, { ...base, recentAvgR: -0.3 }, true, null).stage, "probation", "losing lately");
  assert.equal(promoteSettled(prob, base, true, { taken: 10, closed: 10, wins: 3, pnl: -50, avgR: -0.2 }).stage, "probation", "real trades losing");
  assert.equal(promoteSettled({ stage: "benched", why: "x" }, base, true, null).stage, "benched");
});

test("demo proof: consistent (payoff-adjusted) and profitable, over 8 trades or more", async () => {
  const { consistencyRatio, demoProof, realStats } = await import("./pipeline.js");
  const run = (rs: number[]) => realStats(rs.map((r) => ({ pnl: r * 10, r })), rs.length);
  assert.equal(demoProof(null).ok, false);
  // The owner's kind of setup: 25% wins at +4R vs −1R. Break-even 20% → ratio 1.25, +0.25R a trade.
  const owner = run(Array.from({ length: 12 }, (_, i) => (i % 4 === 0 ? 4 : -1)));
  assert.equal(consistencyRatio(owner)!.toFixed(2), "1.25");
  assert.equal(demoProof(owner).ok, true);
  // 60% wins at 1:1: break-even 50% → 1.2; passes on 10 trades.
  const steady = run([1, -1, 1, -1, 1, 1, -1, 1, -1, 1]);
  assert.equal(consistencyRatio(steady)!.toFixed(2), "1.20");
  assert.equal(demoProof(steady).ok, true);
  // Barely above break-even (ratio ~1.05): not consistent enough.
  const thin = run([1.1, -1, 1.1, -1, 1.1, -1, -1, 1.1, -1, 1.1]);
  assert.ok(consistencyRatio(thin)! < 1.15);
  assert.equal(demoProof(thin).ok, false);
  // Seven winners in a row is still too few; the eighth trade makes it proof.
  assert.equal(demoProof(run(Array(7).fill(1))).ok, false);
  assert.match(demoProof(run(Array(7).fill(1))).why, /needs 8\+ trades/);
  assert.equal(demoProof(run(Array(8).fill(1))).ok, true);
  // One lucky winner isn't proof (needs 3 wins).
  assert.equal(demoProof(run([5, -1])).ok, false);
  // Losing money: never.
  const loser = run([3, -1, -1, -1, -1, 3, -1, -1, -1, -1, 3, -1, -1, -1, -1]);
  assert.equal(demoProof(loser).ok, false);
  assert.match(demoProof(loser).why, /consistency/);
});

test("learning loop: real trades bench, demote and promote lanes", async () => {
  const { realStats, applyRealResults, shrunkR } = await import("./pipeline.js");
  const trades = (rs: number[]) => realStats(rs.map((r) => ({ pnl: r * 10, r })), rs.length);
  const act = { stage: "active" as const, why: "bt" };
  const prob = { stage: "probation" as const, why: "bt" };
  // A lane losing −0.2R every trade used to keep trading forever (bench was only below −0.25R).
  const slowBleed = trades(Array(20).fill(-0.2));
  assert.equal(applyRealResults(prob, slowBleed, 0.1).stage, "benched");
  // Active with a slightly negative real edge → back to probation (not benched).
  const flat = trades([...Array(10).fill(0.5), ...Array(10).fill(-0.62)]);
  assert.ok(shrunkR(flat, 0.1)! < 0 && shrunkR(flat, 0.1)! > -0.08);
  assert.equal(applyRealResults(act, flat, 0.1).stage, "probation");
  // Probation with a strong real record → active.
  const strong = trades([1, -1, 1, 0.5, -1, 1, 2, -1, 1, 0.5, 1, -1, 1, 0.8, 0.4, 1]);
  assert.equal(applyRealResults(prob, strong, 0.1).stage, "active");
  // A good record that turned bad lately → benched.
  const turned = trades([...Array(20).fill(0.8), ...Array(15).fill(-0.6)]);
  assert.equal(turned.recentCount, 15);
  assert.equal(applyRealResults(act, turned, 0.2).stage, "benched");
  assert.match(applyRealResults(act, turned, 0.2).why, /stopped working lately/);
  // Too few trades: no change.
  assert.equal(applyRealResults(act, trades([-1, -1, -1]), 0.2).stage, "active");
  // Mild positive record on probation keeps probation.
  assert.equal(applyRealResults(prob, trades(Array(10).fill(0.05)), 0).stage, "probation");
});

test("live gate: demo promotes, approvals stick, benching sends back to demo, grandfather once", async () => {
  const { liveGate } = await import("./pipeline.js");
  const now = "2026-12-17T00:00:00Z";
  const no = { ok: false, why: "demo-only until proven" };
  const yes = { ok: true, why: "proven on demo: 6 trades" };
  // Not proven, not approved: training on demo.
  assert.equal(liveGate({ stage: "active", why: "backtest" }, { approval: null, proof: no, grandfather: false, oldRuleTraded: true, now }).stage, "learning");
  // Grandfathered once: an active lane under the old rule keeps trading.
  const g = liveGate({ stage: "active", why: "backtest" }, { approval: null, proof: no, grandfather: true, oldRuleTraded: true, now });
  assert.equal(g.stage, "active");
  assert.equal(g.approval?.by, "before-demo-proof");
  // Not for lanes the old rule kept on demo (FX majors, scalping, new playbooks).
  assert.equal(liveGate({ stage: "active", why: "b" }, { approval: null, proof: no, grandfather: true, oldRuleTraded: false, now }).stage, "learning");
  // The approval sticks on later gradings.
  assert.equal(liveGate({ stage: "active", why: "b" }, { approval: g.approval, proof: no, grandfather: false, oldRuleTraded: true, now }).stage, "active");
  // Passing on demo adds it to live, active.
  const p = liveGate({ stage: "probation", why: "b" }, { approval: null, proof: yes, grandfather: false, oldRuleTraded: false, now });
  assert.equal(p.stage, "active");
  assert.equal(p.approval?.by, "demo");
  assert.match(p.why, /added to live/);
  // Live's own results bench it: approval gone.
  const b = liveGate({ stage: "benched", why: "losing here" }, { approval: p.approval, proof: yes, grandfather: false, oldRuleTraded: false, now });
  assert.equal(b.stage, "benched");
  assert.equal(b.approval, null);
});

test("live: demo winners are added, judged on live's own trades, and sent back when they stop paying", async () => {
  const { liveGate, liveRecord, realStats, LIVE_RECORD } = await import("./pipeline.js");
  const own = (rs: number[]) => liveRecord(realStats(rs.map((r) => ({ pnl: r * 10, r })), rs.length));
  const now = "2026-12-22T00:00:00Z";
  const no = { ok: false, why: "demo-only until proven" };
  const yes = { ok: true, why: "proven on demo: 6 trades" };
  const base = { grandfather: false, oldRuleTraded: false, now };
  const demo = { by: "demo" as const, at: "2026-12-20T00:00:00Z" };
  const st = { stage: "probation" as const, why: "backtest" };

  // Not judged on a few trades, unless it is already well down.
  assert.deepEqual([own([]).ok, own([-1, -1, -1]).ok, own([-1, -1, -1, -1]).ok], [true, true, false]);
  // From minTrades it has to be making money.
  assert.equal(own(Array(LIVE_RECORD.minTrades).fill(0.2)).ok, true);
  assert.equal(own([1, 1, 1, -1, -1, -1, -1, -1]).ok, false);
  // A good start doesn't protect a lane that stopped paying lately.
  assert.equal(own([...Array(10).fill(2), ...Array(15).fill(-0.1)]).ok, false);

  // Added even when live's own backtest grade is only probation.
  const added = liveGate(st, { ...base, approval: null, proof: yes, record: own([]) });
  assert.deepEqual([added.stage, added.approval], ["active", { by: "demo", at: now }]);
  // Holding on live: stays on when demo's proof lapses, once live can judge it itself.
  const good = own(Array(8).fill(0.3));
  assert.equal(liveGate(st, { ...base, approval: demo, proof: no, record: good, demoLosing: true }).stage, "active");
  // Before that, losing on demo takes it off.
  assert.equal(liveGate(st, { ...base, approval: demo, proof: no, record: own([0.5]), demoLosing: true }).stage, "benched");
  // Losing on live: benched even though demo still likes it.
  const out = liveGate(st, { ...base, approval: demo, proof: yes, record: own(Array(8).fill(-0.2)) });
  assert.deepEqual([out.stage, out.approval], ["benched", null]);
  assert.match(out.why, /back to demo/);
  // Proven again on demo: added again.
  assert.equal(liveGate(st, { ...base, approval: null, proof: yes, record: own([]) }).stage, "active");
  // A lane live already traded keeps its date, so its live losses still count.
  const kept = liveGate(st, { ...base, approval: { by: "before-demo-proof", at: "2026-12-17T00:00:00Z" }, proof: yes, record: good });
  assert.deepEqual(kept.approval, { by: "demo", at: "2026-12-17T00:00:00Z" });
});

test("demo proof: the latest demo trades have to pay too", async () => {
  const { demoLosing, demoProof, realStats } = await import("./pipeline.js");
  const run = (rs: number[]) => realStats(rs.map((r) => ({ pnl: r * 10, r })), rs.length);
  // Strong overall, but the last 8 trades lose: not proof. A mild dip doesn't pull an approved lane; a bad one does.
  const faded = run([...Array(8).fill(2), ...Array(8).fill(-0.25)]);
  assert.ok(faded.avgR! > 0 && faded.pnl > 0);
  assert.equal(demoProof(faded).ok, false);
  assert.match(demoProof(faded).why, /last 8 -0\.25R avg/);
  assert.equal(demoLosing(faded), false);
  assert.equal(demoLosing(run([...Array(8).fill(2), ...Array(8).fill(-0.5)])), true);
  // The other way round it passes: the losses are behind it.
  const recovered = run([...Array(8).fill(-0.25), ...Array(8).fill(2)]);
  assert.equal(demoProof(recovered).ok, true);
  assert.equal(demoLosing(recovered), false);
  // Too few trades for a recent read: only the overall average counts; no trades isn't losing.
  assert.equal(demoLosing(run([1, 1, -1])), false);
  assert.equal(demoLosing(null), false);
});
