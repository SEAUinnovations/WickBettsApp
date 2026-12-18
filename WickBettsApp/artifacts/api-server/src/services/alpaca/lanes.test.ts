import { test } from "node:test";
import assert from "node:assert/strict";
import { clampParams, describeLane, GRIDS, laneKey, laneStats, mutate, nextStage, replayDay, replaySwing, seedLanes, strikeWindow, swingSignal, swingSignals, type LaneParams, type OptionBarsDay } from "./lanes.js";
import { calendarDaysBetween, nextExpiry, swingExpiry, thirdFriday } from "../options/watchlist.js";
import { occSymbol, parseOcc } from "./client.js";

// 2026-03-10 09:30 ET = 13:30 UTC.
const OPEN = Date.UTC(2026, 2, 10, 13, 30);
const P: LaneParams = { horizon: "0dte", signal: "orb", holdDays: 0, orbMinutes: 15, priceCap: 2, cutoffMin: 13 * 60, tpPct: 100, slPct: 50, timeStopMin: 15 * 60 + 30, minReachPct: 0 };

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
    assert.equal(p.horizon, "0dte");
    for (const k of Object.keys(GRIDS["0dte"]) as Array<Exclude<keyof LaneParams, "horizon">>) assert.ok((GRIDS["0dte"][k] as number[]).includes(p[k] as number), k);
  }
  const seeds = seedLanes();
  // 0DTE is the priority (six SPY ORB variants), plus a day-trade and a swing lane…
  assert.equal(seeds.filter((x) => x.underlying === "SPY" && x.params.signal === "orb").length, 8);
  assert.equal(seeds.filter((x) => x.underlying === "SPY" && x.params.horizon === "0dte" && x.params.signal === "orb").length, 6);
  // …and seven GenesisFX playbooks on SPY 0DTE and day trades.
  assert.equal(seeds.filter((x) => x.underlying === "SPY" && x.params.signal !== "orb").length, 14);
  assert.equal(seeds.filter((x) => x.underlying === "SPX" && x.params.signal !== "orb").length, 7);
  for (const h of ["day", "swing"] as const) assert.ok(seeds.some((x) => x.underlying === "NVDA" && x.params.horizon === h), h);
  assert.equal(new Set(seeds.map((x) => laneKey(x.underlying, x.params))).size, seeds.length);
  assert.ok(seeds.some((x) => x.underlying === "NVDA") && seeds.some((x) => x.underlying === "JPM") && seeds.some((x) => x.underlying === "CAT"));
});

test("replay on real-style option bars: breakout up, call under the cap hits its target", () => {
  const u = underlying((i) => (i < 3 ? 600 : 600 + (i - 2) * 0.2));
  const opts: OptionBarsDay = {
    SPY260310C00600000: { strike: 600, type: "call", bars: optBars((i) => 2.6 + Math.max(0, i - 3) * 0.2) }, // over the cap
    SPY260310C00601000: { strike: 601, type: "call", bars: optBars((i) => (i < 3 ? 1.2 : 1.2 + (i - 3) * 0.15)) },
    SPY260310P00599000: { strike: 599, type: "put", bars: optBars(() => 1) },
  };
  const t = replayDay(u, opts, P, undefined, undefined, false)!; // exit mechanics: no liquidity plan
  assert.equal(t.side, "call");
  assert.equal(t.contract, "SPY260310C00601000");
  assert.equal(t.reason, "target");
  assert.ok(t.entry <= 2.0 + 0.1);
  assert.ok(t.pnlUsd > 0 && t.r > 1.5);
  // With a 9:55 ET first entry, the trade goes in on a later candle, never before 9:55.
  const late = replayDay(u, opts, P, 9 * 60 + 55, undefined, false);
  assert.ok(!late || late.entryMin === undefined || late.entryMin >= 9 * 60 + 55);
});

test("replay: the stop is taken before the target in the same bar", () => {
  const u = underlying((i) => (i < 3 ? 600 : 600 + (i - 2) * 0.2));
  const bars = optBars(() => 1);
  bars[4] = { ...bars[4]!, h: 3, l: 0.3 };
  // Exit mechanics on the 9:45 candle (0 = no first-entry wait).
  const t = replayDay(u, { SPY260310C00601000: { strike: 601, type: "call", bars } }, P, 0, undefined, false)!;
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
  // Guide 06: 20 days at t ≈ 1.8 could still be luck; the same edge over 40 days clears t = 2.
  assert.ok((a.tStat ?? 0) > 0 && (a.tStat ?? 0) < 2);
  assert.equal(nextStage("paper", a, a).stage, "paper");
  assert.match(nextStage("paper", a, a).why, /could still be luck/);
  const longer = laneStats([...steady, ...steady.map((t) => ({ ...t, date: t.date.replace("2026-03", "2026-04") }))]);
  assert.ok((longer.tStat ?? 0) >= 2);
  assert.equal(nextStage("paper", a, longer).stage, "proven");
  assert.equal(nextStage("paper", a, laneStats(steady.map((t) => ({ ...t, pnlUsd: -Math.abs(t.pnlUsd), r: -1 })))).stage, "retired");
  assert.equal(nextStage("paper", a, laneStats(steady.slice(0, 3))).stage, "paper");
});

test("strike window covers the day's range", () => {
  const w = strikeWindow(underlying((i) => 600 + i * 0.05), 1, 2);
  assert.ok(w[0]! <= 598 && w[w.length - 1]! >= 606);
});

test("replay trails profits like GenesisFX: a run-up that fades exits on the trailing stop in profit", () => {
  const u = underlying((i) => (i < 3 ? 600 : 600 + (i - 2) * 0.2));
  // Option runs from 1.00 to ~1.90 (below the +100% target) then falls back.
  const bars = optBars((i) => (i < 3 ? 1 : i < 9 ? 1 + (i - 3) * 0.15 : Math.max(0.2, 1.9 - (i - 9) * 0.2)));
  const t = replayDay(u, { SPY260310C00601000: { strike: 601, type: "call", bars } }, P, 0, undefined, false)!;
  assert.equal(t.reason, "trail");
  assert.ok(t.pnlUsd > 0, `trail locked a profit (${t.pnlUsd})`);
});

test("horizons: legacy params are 0DTE; day and swing have their own grids and caps", () => {
  const legacy = clampParams({ orbMinutes: 15, priceCap: 1, cutoffMin: 13 * 60, tpPct: 100, slPct: 50, timeStopMin: 15 * 60 + 30 } as Partial<LaneParams>);
  assert.equal(legacy.horizon, "0dte");
  assert.equal(legacy.priceCap, 1);
  const day = clampParams({ horizon: "day", priceCap: 4 });
  assert.equal(day.priceCap, 4);
  const swing = clampParams({ horizon: "swing", priceCap: 8, holdDays: 10 });
  assert.equal(swing.priceCap, 8);
  assert.equal(swing.holdDays, 10);
  assert.match(describeLane("NVDA", swing), /swing/);
  assert.notEqual(laneKey("SPY", legacy), laneKey("SPY", { ...legacy, horizon: "day" }));
  let p = swing;
  let r = 0.3;
  for (let i = 0; i < 40; i++) {
    p = mutate(p, () => (r = (r * 9301 + 49297) % 233280 / 233280));
    assert.equal(p.horizon, "swing");
    assert.ok(GRIDS.swing.priceCap.includes(p.priceCap) && GRIDS.swing.holdDays.includes(p.holdDays));
  }
});

test("expiries: next expiry for day trades, a monthly 3+ weeks out for swings", () => {
  assert.equal(nextExpiry("SPY", "2026-12-04"), "2026-12-07"); // Fri → Mon (daily expiries)
  assert.equal(nextExpiry("NVDA", "2026-12-04"), "2026-12-11"); // Fri → next Fri (weeklies)
  assert.equal(nextExpiry("NVDA", "2026-12-08"), "2026-12-11");
  assert.equal(thirdFriday(2026, 12), "2026-12-18");
  assert.equal(swingExpiry("2026-12-08"), "2027-01-15");
  assert.ok(calendarDaysBetween("2026-12-08", swingExpiry("2026-12-08")) >= 21);
});

// Daily bars from 2026-01-02 on (weekends included is fine for a pure test).
const DAY0 = Date.UTC(2026, 0, 2, 14, 30);
const daily = (path: (i: number) => number, n: number) =>
  Array.from({ length: n }, (_, i) => {
    const o = path(i), c = path(i + 1);
    return { t: DAY0 + i * 86_400_000, o, h: Math.max(o, c) + 0.2, l: Math.min(o, c) - 0.2, c };
  });

test("swing signal: a 20-day breakout in the direction of the 50-day trend", () => {
  // Uptrend with a flat base, then a breakout on day 70.
  const up = daily((i) => (i < 50 ? 100 + i * 0.4 : i < 70 ? 120 + Math.sin(i) * 0.3 : 120 + (i - 69) * 1.5), 75);
  assert.equal(swingSignal(up, 60), null);
  const s = swingSignal(up, 70);
  assert.equal(s?.side, "call");
  assert.ok(swingSignals(up).some((x) => x.i === 70));
  // Same breakout against a falling 50-day average: no call.
  const down = daily((i) => (i < 50 ? 160 - i * 0.8 : i < 70 ? 120 + Math.sin(i) * 0.3 : 120 + (i - 69) * 0.2), 72);
  assert.notEqual(swingSignal(down, 70)?.side, "call");
});

test("swing replay: next-day entry under the cap, trailing, out after the holding days", () => {
  const sig = { date: "2026-03-10", side: "call" as const, price: 120 };
  const start = Date.UTC(2026, 2, 11, 14, 30);
  const bars = (path: (i: number) => number) =>
    Array.from({ length: 20 }, (_, i) => {
      const o = path(i), c = path(i + 1);
      return { t: start + i * 86_400_000, o, h: Math.max(o, c), l: Math.min(o, c), c };
    });
  const p = clampParams({ horizon: "swing", priceCap: 5, tpPct: 100, slPct: 40, holdDays: 5 });
  // Over the cap ATM; the next strike drifts up slowly → held to the time limit.
  const t = replaySwing(sig, {
    A: { strike: 120, type: "call", expiry: "2026-04-17", bars: bars(() => 9) },
    B: { strike: 122.5, type: "call", expiry: "2026-04-17", bars: bars((i) => 4 + i * 0.1) },
  }, p)!;
  assert.equal(t.contract, "B");
  assert.equal(t.reason, "time");
  assert.equal(t.exitDate, "2026-03-16");
  assert.ok(t.pnlUsd > 0);
  // Runs up then gives it back: the trail locks profit instead of the full stop.
  const t2 = replaySwing(sig, { B: { strike: 122.5, type: "call", expiry: "2026-04-17", bars: bars((i) => (i <= 4 ? 4 + i * 0.8 : 7.2 - (i - 4) * 1.5)) } }, { ...p, holdDays: 15 })!;
  assert.equal(t2.reason, "trail");
  assert.ok(t2.pnlUsd > 0);
  // Close to expiry: out at 7 days left even inside the holding window.
  const t3 = replaySwing(sig, { B: { strike: 122.5, type: "call", expiry: "2026-03-20", bars: bars(() => 4) } }, { ...p, holdDays: 15 })!;
  assert.equal(t3.reason, "time");
  assert.ok(calendarDaysBetween(t3.exitDate!, "2026-03-20") <= 7);
});

test("stages need a real win rate and profit factor, per horizon", () => {
  const base = { trades: 30, expectancyUsd: 10, expectancyR: 0.2, maxDrawdownUsd: 50, weeks: 6, winningWeeks: 0.7, totalUsd: 300, consistency: 0.7, score: 0.2, tStat: 3, days: 30 };
  // Guide 03: expected value, not win rate, earns a paper test. 30% wins with +0.2R is on probation.
  const lowWr = nextStage("study", { ...base, winRate: 0.3, profitFactor: 1.6 }, null, null, "0dte");
  assert.equal(lowWr.stage, "paper");
  assert.match(lowWr.why, /probation: win rate 30% \(needs 40%\)/);
  assert.equal(nextStage("study", { ...base, winRate: 0.42, profitFactor: 1.6 }, null, null, "0dte").stage, "paper");
  // No edge after costs: retired whatever the win rate.
  assert.equal(nextStage("study", { ...base, expectancyR: -0.05, winRate: 0.7, profitFactor: 0.9 }, null, null, "0dte").stage, "retired");
  // The win-rate floor still gates Active: day trades need 45%.
  assert.equal(nextStage("paper", { ...base, winRate: 0.5, profitFactor: 1.6 }, { ...base, winRate: 0.42, profitFactor: 1.6 }, null, "day").stage, "paper");
  assert.equal(nextStage("paper", { ...base, winRate: 0.5, profitFactor: 1.6 }, { ...base, winRate: 0.5, profitFactor: 1.6 }, null, "day").stage, "proven");
  // Profit factor under 1.2 keeps a paper lane testing.
  const p = { ...base, winRate: 0.5, profitFactor: 1.1 };
  assert.equal(nextStage("paper", p, p, p, "0dte").stage, "paper");
  assert.equal(nextStage("paper", p, { ...p, profitFactor: 1.5 }, p, "0dte").stage, "proven");
});

test("SPX 0DTE lanes: modeled SPXW bars replay like real ones, entry ≤ $2", async () => {
  const { modelOptionsDay, spxwSymbol } = await import("./lanes.js");
  // 09:30–15:55 NY on 2026-12-01 (UTC−5): a breakout up after the first 15 minutes.
  const t0 = Date.UTC(2026, 11, 1, 14, 30);
  const spx = Array.from({ length: 78 }, (_, i) => {
    const px = i < 3 ? 6000 + (i % 2 ? 3 : -3) : 6000 + (i - 2) * 1.2;
    // Trend candles close near their highs (a strong close is part of the entry check).
    return { t: t0 + i * 300_000, o: px - 0.5, h: px + 0.3, l: px - 1.5, c: px };
  });
  const opts = modelOptionsDay(spx, 16);
  assert.ok(opts[spxwSymbol("2026-12-01", "call", 6000)]);
  assert.equal(opts[spxwSymbol("2026-12-01", "call", 6000)]!.bars.length, 78);
  const p = clampParams({ horizon: "0dte", orbMinutes: 15, priceCap: 2, cutoffMin: 13 * 60, tpPct: 100, slPct: 50, timeStopMin: 15 * 60 + 30, minReachPct: 0 });
  const t = replayDay(spx, opts, p, undefined, undefined, false);
  assert.ok(t, "a trade");
  assert.equal(t!.side, "call");
  assert.ok(t!.entry <= 2.1, `entry ${t!.entry}`);
  assert.match(t!.contract, /^SPXW261201C/);
});
