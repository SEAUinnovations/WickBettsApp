import { test } from "node:test";
import assert from "node:assert/strict";
import { closedOn, genesisIdea, greeksConfluence, isGenesisSignal, underlyingExit, underlyingLevels } from "./genesisOptions.js";
import { clampParams, describeLane, laneKey, replayGenesisDay, type OptionBarsDay } from "./lanes.js";

const OPEN = Date.UTC(2026, 2, 10, 13, 30); // 09:30 ET

test("Greeks inform, only a wide spread blocks", () => {
  const ok = greeksConfluence({ bid: 0.95, ask: 1.0, mid: 0.975, delta: 0.45, theta: -0.4 }, 1.5, 0.5);
  assert.equal(ok.ok, true, ok.reason);
  assert.match(ok.reason, /info only/);
  // Delta outside the band: noted, not blocking (it swings with momentum).
  const far = greeksConfluence({ bid: 0.95, ask: 1.0, mid: 0.975, delta: 0.1, theta: -0.4 }, 1.5, 0.5);
  assert.equal(far.ok, true);
  assert.match(far.reason, /watch: delta 0.10/);
  assert.equal(far.tags.delta, false);
  // Theta eats the move: noted.
  const thin = greeksConfluence({ bid: 0.95, ask: 1.0, mid: 0.975, delta: 0.45, theta: -0.5 }, 0.6, 0.5);
  assert.equal(thin.ok, true);
  assert.match(thin.reason, /thin payoff/);
  // A wide spread is a real cost: blocks.
  const wide = greeksConfluence({ bid: 0.6, ask: 1.0, mid: 0.8, delta: 0.45, theta: -0.4 }, 1.5, 0.5);
  assert.equal(wide.ok, false);
  assert.match(wide.reason, /spread/);
  // Missing Greeks (modeled SPX chain) never block.
  assert.equal(greeksConfluence({ bid: 0.95, ask: 1.0, mid: 0.975, delta: null, theta: null }, 1.5, 0.5).ok, true);
});

test("underlying stop and target from a GenesisFX idea", () => {
  const lv = underlyingLevels({ side: "buy", referencePrice: 600, stopDistance: 1, targetDistance: 3, barTime: 0, reason: "" }, 2);
  assert.deepEqual(lv, { stop: 599, target: 603 });
  assert.equal(underlyingExit("call", 598.9, lv), "underlying stop");
  assert.equal(underlyingExit("call", 603.2, lv), "underlying target");
  assert.equal(underlyingExit("call", 601, lv), null);
  const sh = underlyingLevels({ side: "sell", referencePrice: 600, stopDistance: 1, barTime: 0, reason: "" }, 2);
  assert.deepEqual(sh, { stop: 601, target: 598 });
  assert.equal(underlyingExit("put", 597.9, sh), "underlying target");
});

test("old lanes stay ORB lanes with the same key; GenesisFX lanes say so", () => {
  const old = clampParams({ horizon: "0dte", orbMinutes: 15, priceCap: 2, cutoffMin: 13 * 60, tpPct: 100, slPct: 50, timeStopMin: 15 * 60 + 30 });
  assert.equal(old.signal, "orb");
  assert.equal(laneKey("SPY", old).split("|").length, 10);
  const g = clampParams({ ...old, signal: "smc_15m" });
  assert.equal(isGenesisSignal(g.signal), true);
  assert.match(laneKey("SPY", g), /\|smc_15m$/);
  assert.match(describeLane("SPY", g), /GenesisFX S\/R \+ FVG \+ RSI.*Greeks/);
  // Swing lanes keep their daily-chart signal.
  assert.equal(clampParams({ horizon: "swing", signal: "smc_15m" }).signal, "orb");
});

test("15m playbooks only decide on their own candle close; closed bars only", () => {
  const bars = Array.from({ length: 30 }, (_, i) => ({ t: OPEN + i * 300_000, o: 600, h: 601, l: 599, c: 600, v: 1000 }));
  const closeT = OPEN + 10 * 300_000; // 10:20, not a 15m boundary
  assert.equal(genesisIdea("smc_15m", bars, "SPY", closeT), null);
  const q = closedOn(bars, 900_000, OPEN + 9 * 300_000);
  assert.equal(q.length, 3);
  assert.equal((q[0] as unknown as { v: number }).v, 3000);
});

test("GenesisFX replay runs over a session without trading on flat tape", () => {
  const hist = Array.from({ length: 78 * 10 }, (_, i) => {
    const day = Math.floor(i / 78);
    const t = OPEN - (9 - day) * 86_400_000 + (i % 78) * 300_000;
    return { t, o: 600, h: 600.2, l: 599.8, c: 600 };
  });
  const options: OptionBarsDay = {};
  const p = clampParams({ horizon: "0dte", signal: "ema_15m", priceCap: 2 });
  assert.equal(replayGenesisDay(hist, "2026-03-10", options, p, "SPY"), null);
  assert.equal(replayGenesisDay(hist, "2026-03-10", options, clampParams({ horizon: "0dte" }), "SPY"), null);
});
