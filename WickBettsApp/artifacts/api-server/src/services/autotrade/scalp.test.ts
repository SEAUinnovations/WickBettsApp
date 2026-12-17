import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluateScalp, inScalpHours, SCALP } from "./scalp.js";
import { gradeLane, playbookByKey, simulateLane, stageFor } from "./pipeline.js";
import type { Bar } from "./strategy.js";

const M5 = 300_000;
const at = (hhmm: string) => Date.parse(`2026-12-10T${hhmm}:00Z`);

/**
 * Uptrend (bars ~0.4 wide), then a 3-bar dip back to the 20 EMA, then a strong
 * bar up past the prior bar's high. Ends at `end`. dir -1 mirrors it.
 */
function longSetup(end: number, dir: 1 | -1 = 1, vol = true): Bar[] {
  const n = 80;
  const pad = 0.15;
  const bars: Array<Bar & { v?: number }> = [];
  let p = 100;
  const push = (t: number, o: number, c: number, v: number) =>
    bars.push({ t, o, h: Math.max(o, c) + pad, l: Math.min(o, c) - pad, c, ...(vol ? { v } : {}) });
  for (let k = 0; k < n - 4; k++) {
    const o = p;
    p += dir * 0.1;
    push(end - (n - 1 - k) * M5, o, p, 100);
  }
  for (let k = 0; k < 3; k++) {
    const o = p;
    p -= dir * 0.3;
    push(end - (3 - k) * M5, o, p, 100);
  }
  const o = p;
  push(end, o, p + dir * 0.5, 150);
  return bars;
}

test("scalp hours by market (UTC)", () => {
  assert.equal(inScalpHours("EURUSD", at("08:00")), true);
  assert.equal(inScalpHours("EURUSD", at("12:00")), false);
  assert.equal(inScalpHours("NAS100", at("14:00")), true);
  assert.equal(inScalpHours("NAS100", at("09:00")), false);
  assert.equal(inScalpHours("BTCUSD", at("20:30")), true);
  assert.equal(inScalpHours("BTCUSD", at("03:00")), false);
});

test("long scalp: trend, pullback to EMA20, strong bar → buy with a tight stop and 1.2R target", () => {
  const idea = evaluateScalp(longSetup(at("14:00")), "NAS100");
  assert.ok(idea, "expected a signal");
  assert.equal(idea!.side, "buy");
  assert.ok(idea!.stopDistance > 0);
  assert.ok(Math.abs(idea!.targetDistance! - idea!.stopDistance * SCALP.rr) < 1e-9);
});

test("short scalp mirrors the long", () => {
  const idea = evaluateScalp(longSetup(at("14:00"), -1), "NAS100");
  assert.ok(idea);
  assert.equal(idea!.side, "sell");
});

test("no scalp outside the market's busy hours", () => {
  assert.equal(evaluateScalp(longSetup(at("09:00")), "NAS100"), null);
});

test("no scalp when the trigger bar's volume is below average", () => {
  const bars = longSetup(at("14:00")) as Array<Bar & { v?: number }>;
  bars[bars.length - 1]!.v = 50;
  assert.equal(evaluateScalp(bars, "NAS100"), null);
});

test("no scalp in a flat market (no trend)", () => {
  const end = at("14:00");
  const bars: Bar[] = Array.from({ length: 80 }, (_, k) => ({ t: end - (79 - k) * M5, o: 100, h: 100.05, l: 99.95, c: k % 2 ? 100.02 : 99.98 }));
  assert.equal(evaluateScalp(bars, "NAS100"), null);
});

test("backtest: the pipeline replays the scalp lane and grades it", async () => {
  const pb = playbookByKey("scalp_5m")!;
  assert.equal(pb.type, "scalp");
  // Ten days of repeating trend-pullback legs during NY hours.
  const bars: Bar[] = [];
  let p = 100;
  const start = Date.parse("2026-11-02T13:30:00Z");
  for (let d = 0; d < 10; d++) {
    for (let k = 0; k < 42; k++) {
      const t = start + d * 86_400_000 + k * M5;
      const leg = k % 14;
      const o = p;
      p += leg < 10 ? 0.12 : -0.25;
      bars.push({ t, o, h: Math.max(o, p) + 0.04, l: Math.min(o, p) - 0.04, c: p });
    }
  }
  const trades = await simulateLane(bars, pb, { spread: 0.01, symbol: "NAS100" });
  assert.ok(trades.length > 0, "the scalp lane should find setups in trending data");
  for (const t of trades) assert.ok(t.r <= SCALP.rr + 0.01, "a scalp never makes more than its target");
  const stats = gradeLane(trades, bars.at(-1)!.t);
  assert.ok(typeof stageFor(stats).stage === "string");
});

test("scalp spread rules: share of stop, net R after costs, normal spread on live", async () => {
  const { scalpSpreadCheck } = await import("./scalp.js");
  // Stop 1.0, target 1.2: spread 0.05 is fine.
  assert.equal(scalpSpreadCheck({ spread: 0.05, stopDistance: 1, targetDistance: 1.2 }).ok, true);
  // Spread 0.15 = 15% of the stop: too much for a scalp (every bot allows 15%).
  assert.equal(scalpSpreadCheck({ spread: 0.15, stopDistance: 1, targetDistance: 1.2 }).ok, false);
  // Spread 0.1 = 10% of the stop but after costs (1.2-0.1)/(1+0.1) = 1.0R: just passes.
  assert.equal(scalpSpreadCheck({ spread: 0.1, stopDistance: 1, targetDistance: 1.2 }).ok, true);
  // Live: needs a known normal spread, and no more than 1.3× it.
  assert.equal(scalpSpreadCheck({ spread: 0.05, stopDistance: 1, targetDistance: 1.2, live: true, normalSpread: null }).ok, false);
  assert.equal(scalpSpreadCheck({ spread: 0.05, stopDistance: 1, targetDistance: 1.2, live: true, normalSpread: 0.03 }).ok, false);
  assert.equal(scalpSpreadCheck({ spread: 0.05, stopDistance: 1, targetDistance: 1.2, live: true, normalSpread: 0.045 }).ok, true);
  // The SOLUSD case from Dec 14: 0.16 stop inside a ~0.4 spread.
  assert.equal(scalpSpreadCheck({ spread: 0.4, stopDistance: 0.16, targetDistance: 0.19 }).ok, false);
});

test("backtest skips scalps the spread doesn't allow", async () => {
  const pb = playbookByKey("scalp_5m")!;
  const bars: Bar[] = [];
  let p = 100;
  const start = Date.parse("2026-11-02T13:30:00Z");
  for (let d = 0; d < 10; d++) {
    for (let k = 0; k < 42; k++) {
      const t = start + d * 86_400_000 + k * M5;
      const leg = k % 14;
      const o = p;
      p += leg < 10 ? 0.12 : -0.25;
      bars.push({ t, o, h: Math.max(o, p) + 0.04, l: Math.min(o, p) - 0.04, c: p });
    }
  }
  const cheap = await simulateLane(bars, pb, { spread: 0.01, symbol: "NAS100" });
  const costly = await simulateLane(bars, pb, { spread: 5, symbol: "NAS100" });
  assert.ok(cheap.length > 0);
  assert.equal(costly.length, 0, "a spread wider than 10% of every stop allows no scalps");
});

test("trend pullback 1:2: same entry as the scalp, 2R target, Asia and London hours too", async () => {
  const { evaluateTrendPullback, PULLBACK } = await import("./scalp.js");
  // 09:00 UTC is outside NAS100's scalp window (and 03:00 UTC is the Asia session).
  for (const hhmm of ["09:00", "03:00", "14:00"]) {
    const idea = evaluateTrendPullback(longSetup(at(hhmm)), "NAS100");
    assert.ok(idea, `expected a pullback signal at ${hhmm}`);
    assert.equal(idea!.side, "buy");
    assert.ok(Math.abs(idea!.targetDistance! - idea!.stopDistance * PULLBACK.rr) < 1e-9);
    assert.match(idea!.reason, /^Trend pullback:/);
  }
  const short = evaluateTrendPullback(longSetup(at("03:00"), -1), "EURUSD");
  assert.equal(short?.side, "sell");
  // The scalp itself is unchanged: still busy hours only, still 1.2R.
  assert.equal(evaluateScalp(longSetup(at("09:00")), "NAS100"), null);
  assert.equal(evaluateScalp(longSetup(at("14:00")), "NAS100")!.targetDistance, evaluateScalp(longSetup(at("14:00")), "NAS100")!.stopDistance * SCALP.rr);
});

test("pullback_5m / pullback_15m playbooks replay in the backtest at 2R", async () => {
  for (const key of ["pullback_5m", "pullback_15m"]) {
    const pb = playbookByKey(key)!;
    assert.equal(pb.type, "trend_pullback");
    assert.equal(pb.rewardRiskRatio, 2);
  }
  const pb = playbookByKey("pullback_5m")!;
  const bars: Bar[] = [];
  let p = 100;
  // Around the clock, Asia hours included.
  const start = Date.parse("2026-11-02T00:00:00Z");
  for (let k = 0; k < 2000; k++) {
    const t = start + k * M5;
    const leg = k % 14;
    const o = p;
    p += leg < 10 ? 0.12 : -0.25;
    bars.push({ t, o, h: Math.max(o, p) + 0.04, l: Math.min(o, p) - 0.04, c: p });
  }
  const trades = await simulateLane(bars, pb, { spread: 0.01, symbol: "NAS100" });
  assert.ok(trades.length > 0);
  assert.ok(trades.some((t) => new Date(t.t).getUTCHours() < 13), "takes setups outside NY hours");
});
