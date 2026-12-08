import { test } from "node:test";
import assert from "node:assert/strict";
import { clampParams, laneStats, mutate, nextStage, PARAM_GRID, replayDay, seedLanes, strikeWindow, type LaneParams, type OptionBarsDay } from "./lanes.js";
import { occSymbol, parseOcc } from "./client.js";

// 2026-03-10 09:30 ET = 13:30 UTC.
const OPEN = Date.UTC(2026, 2, 10, 13, 30);
const P: LaneParams = { orbMinutes: 15, priceCap: 2, cutoffMin: 13 * 60, tpPct: 100, slPct: 50, timeStopMin: 15 * 60 + 30, minReachPct: 0 };

function underlying(path: (i: number) => number) {
  return Array.from({ length: 78 }, (_, i) => {
    const o = path(i), c = path(i + 1);
    return { t: OPEN + i * 300_000, o, h: Math.max(o, c) + 0.05, l: Math.min(o, c) - 0.05, c };
  });
}
function optBars(path: (i: number) => number) {
  return Array.from({ length: 78 }, (_, i) => {
    const o = path(i), c = path(i + 1);
    return { t: OPEN + i * 300_000, o, h: Math.max(o, c), l: Math.min(o, c), c };
  });
}

test("OCC symbols round-trip", () => {
  const s = occSymbol("SPY", "2026-12-08", "call", 600);
  assert.equal(s, "SPY261208C00600000");
  assert.deepEqual(parseOcc(s), { underlying: "SPY", expiry: "2026-12-08", type: "call", strike: 600 });
  assert.equal(occSymbol("QQQ", "2026-12-08", "put", 512.5), "QQQ261208P00512500");
});

test("params stay on the grid and never above $2.00", () => {
  assert.equal(clampParams({ ...P, priceCap: 3 } as LaneParams).priceCap <= 2, true);
  let p = P;
  let r = 0.1;
  for (let i = 0; i < 50; i++) {
    p = mutate(p, () => (r = (r * 9301 + 49297) % 233280 / 233280));
    for (const k of Object.keys(PARAM_GRID) as Array<keyof LaneParams>) assert.ok((PARAM_GRID[k] as number[]).includes(p[k] as number), k);
  }
  const seeds = seedLanes();
  assert.equal(seeds.filter((x) => x.underlying === "SPY").length, 6);
  assert.ok(seeds.some((x) => x.underlying === "NVDA") && seeds.some((x) => x.underlying === "JPM") && seeds.some((x) => x.underlying === "CAT"));
});

test("replay on real-style option bars: breakout up, call under the cap hits its target", () => {
  const u = underlying((i) => (i < 3 ? 600 : 600 + (i - 2) * 0.2));
  const opts: OptionBarsDay = {
    SPY260310C00600000: { strike: 600, type: "call", bars: optBars((i) => 2.6 + Math.max(0, i - 3) * 0.2) }, // over the cap
    SPY260310C00601000: { strike: 601, type: "call", bars: optBars((i) => (i < 3 ? 1.2 : 1.2 + (i - 3) * 0.15)) },
    SPY260310P00599000: { strike: 599, type: "put", bars: optBars(() => 1) },
  };
  const t = replayDay(u, opts, P)!;
  assert.equal(t.side, "call");
  assert.equal(t.contract, "SPY260310C00601000");
  assert.equal(t.reason, "target");
  assert.ok(t.entry <= 2.0 + 0.1);
  assert.ok(t.pnlUsd > 0 && t.r > 1.5);
});

test("replay: the stop is taken before the target in the same bar", () => {
  const u = underlying((i) => (i < 3 ? 600 : 600 + (i - 2) * 0.2));
  const bars = optBars(() => 1);
  bars[4] = { ...bars[4]!, h: 3, l: 0.3 };
  const t = replayDay(u, { SPY260310C00601000: { strike: 601, type: "call", bars } }, P)!;
  assert.equal(t.reason, "stop");
  assert.ok(t.pnlUsd < 0);
});

test("stats put consistency first; stages follow the record", () => {
  const steady = Array.from({ length: 20 }, (_, i) => ({ date: `2026-03-${String(2 + i).padStart(2, "0")}`, pnlUsd: i % 3 === 0 ? -50 : 60, r: i % 3 === 0 ? -1 : 1.2 }));
  const streaky = [...Array.from({ length: 19 }, (_, i) => ({ date: `2026-03-${String(2 + i).padStart(2, "0")}`, pnlUsd: -50, r: -1 })), { date: "2026-03-23", pnlUsd: 1500, r: 30 }];
  const a = laneStats(steady);
  const b = laneStats(streaky);
  assert.ok(a.winningWeeks > b.winningWeeks);
  assert.ok(a.consistency > b.consistency);
  assert.equal(nextStage("study", a, null).stage, "paper");
  assert.equal(nextStage("study", laneStats(steady.slice(0, 5)), null).stage, "retired");
  assert.equal(nextStage("paper", a, a).stage, "proven");
  assert.equal(nextStage("paper", a, laneStats(steady.map((t) => ({ ...t, pnlUsd: -Math.abs(t.pnlUsd), r: -1 })))).stage, "retired");
  assert.equal(nextStage("paper", a, laneStats(steady.slice(0, 6))).stage, "paper");
});

test("strike window covers the day's range", () => {
  const w = strikeWindow(underlying((i) => 600 + i * 0.05), 1, 2);
  assert.ok(w[0]! <= 598 && w[w.length - 1]! >= 606);
});

test("replay trails profits like GenesisFX: a run-up that fades exits on the trailing stop in profit", () => {
  const u = underlying((i) => (i < 3 ? 600 : 600 + (i - 2) * 0.2));
  // Option runs from 1.00 to ~1.90 (below the +100% target) then falls back.
  const bars = optBars((i) => (i < 3 ? 1 : i < 9 ? 1 + (i - 3) * 0.15 : Math.max(0.2, 1.9 - (i - 9) * 0.2)));
  const t = replayDay(u, { SPY260310C00601000: { strike: 601, type: "call", bars } }, P)!;
  assert.equal(t.reason, "trail");
  assert.ok(t.pnlUsd > 0, `trail locked a profit (${t.pnlUsd})`);
});
