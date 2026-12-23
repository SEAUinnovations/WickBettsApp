import { test } from "node:test";
import assert from "node:assert/strict";
import { breakevenTrigger, emergencyStop, optionTrailStop, stopBreached, trailStop } from "./trailing.js";

test("no change until the trade is in profit", () => {
  assert.equal(trailStop("buy", 100, 2, 100, 98), null);
  assert.equal(trailStop("buy", 100, 2, 99, 98), null);
});

test("follows the best price at 1R, locks break-even at +1R, tightens at +2R", () => {
  // Before 20% of the way to the target (default 2R target: +0.8): best − 1R.
  assert.equal(trailStop("buy", 100, 2, 100.5, 98), 98.5);
  // +0.5R is past 20% of the target: the stop goes to break-even (entry + 0.05R) at least.
  assert.equal(trailStop("buy", 100, 2, 101, 98), 100.1);
  assert.equal(trailStop("buy", 100, 2, 102, 99), 100.2); // +1R → at least entry + 0.1R
  assert.equal(trailStop("buy", 100, 2, 105, 100.2), 103.5); // +2.5R → best − 0.75R
});

test("never loosens and ignores tiny moves; shorts mirror", () => {
  assert.equal(trailStop("buy", 100, 2, 100.6, 99), null); // trail would be 98.6 < 99, not yet at break-even
  assert.equal(trailStop("buy", 100, 2, 101.1, 100.1), null); // only 0.05R better
  assert.equal(trailStop("sell", 100, 2, 99.5, 102), 101.5);
  assert.equal(trailStop("sell", 100, 2, 99, 102), 99.9); // past 20% of the target: break-even
  assert.equal(trailStop("sell", 100, 2, 95, 101), 96.5);
});

test("break-even at 20% of the way to the target", () => {
  // Target 10 away: arms at +2 (20%), even though that's only +1R.
  assert.equal(breakevenTrigger("buy", 100, 2, 10), 102);
  assert.equal(trailStop("buy", 100, 2, 101.9, 98, 10), 99.9); // not armed: best − 1R
  assert.equal(trailStop("buy", 100, 2, 102, 99.9, 10), 100.2); // armed at +2: entry + 0.1R from the +1R lock
  // A 20%-armed trade with a small gain: the floor is entry + 0.05R.
  assert.equal(trailStop("buy", 100, 4, 101, 96, 5), 100.2);
  assert.equal(trailStop("sell", 100, 4, 99, 104, 5), 99.8);
});

test("the bot's own stop check and the emergency stop", () => {
  assert.equal(stopBreached("buy", 3762, 3815.49), true); // the XAUUSD long that ran through its stop
  assert.equal(stopBreached("buy", 3820, 3815.49), false);
  assert.equal(stopBreached("sell", 101, 100), true);
  assert.equal(stopBreached("sell", 0, 100), false); // no quote: no action
  assert.equal(emergencyStop("buy", 3833.18).toFixed(2), "3794.85");
  assert.equal(emergencyStop("sell", 100).toFixed(2), "101.00");
});

test("options: no trail and no break-even until the contract is up 25%", () => {
  // $1.00 entry, 50% stop (risk $0.50), 100% target ($1.00 away).
  assert.equal(optionTrailStop(1, 0.5, 1.2, 0.5, 1), null); // +20%: would arm break-even for stock, not for options
  assert.equal(optionTrailStop(1, 0.5, 1.24, 0.5, 1), null);
  const at25 = optionTrailStop(1, 0.5, 1.25, 0.5, 1);
  assert.ok(at25 !== null && at25 >= 1, `stop ${at25}`); // +25%: break-even (entry + buffer) at least
  // Bigger winner: the normal trail follows it.
  assert.ok(optionTrailStop(1, 0.5, 2, 1.025, 1)! > 1.4);
});

// ── Engulfing 1H candle trail (aggressive) ──
import { engulfTrailStop, engulfsFor, type Candle } from "./trailing.js";

const H = 3_600_000;
const T0 = Date.UTC(2026, 11, 15, 14, 0);
const c = (k: number, o: number, h: number, l: number, cl: number): Candle => ({ t: T0 + k * H, o, h, l, c: cl });

test("engulfing: a body that covers the prior body, in the trade's direction", () => {
  const red = c(0, 101, 101.5, 99.5, 100);
  assert.equal(engulfsFor("buy", red, c(1, 99.8, 102.4, 99.2, 102)), true);
  // Green but doesn't cover the prior body.
  assert.equal(engulfsFor("buy", red, c(1, 100.2, 101.2, 100, 100.9)), false);
  // Red engulfing: not for a long, yes for a short.
  const bigRed = c(1, 101.3, 101.6, 98.8, 99.2);
  assert.equal(engulfsFor("buy", c(0, 100, 101, 99.8, 100.8), bigRed), false);
  assert.equal(engulfsFor("sell", c(0, 100, 101, 99.8, 100.8), bigRed), true);
});

test("a long trails to just under the engulfing candle's low, and only tightens", () => {
  const openedAt = T0 + 30 * 60_000; // opened inside candle 0
  const bars = [c(0, 101, 101.5, 99.5, 100), c(1, 99.8, 102.4, 99.6, 102)];
  // risk 2 (entry 100, stop 98): new stop = 99.6 − 0.05×2 = 99.5
  assert.ok(Math.abs(engulfTrailStop("buy", bars, openedAt, 2, 98, 102.2)! - 99.5) < 1e-9);
  // Already tighter than that: no change.
  assert.equal(engulfTrailStop("buy", bars, openedAt, 2, 100, 102.2), null);
  // Not engulfing: nothing.
  assert.equal(engulfTrailStop("buy", [bars[0]!, c(1, 100.2, 101.2, 100, 100.9)], openedAt, 2, 98, 101), null);
  // Price already back near the wick: no move that would close it on the spot.
  assert.equal(engulfTrailStop("buy", bars, openedAt, 2, 98, 99.6), null);
});

test("a short trails to just above the engulfing candle's high", () => {
  const bars = [c(0, 100, 101, 99.8, 100.8), c(1, 101.3, 101.6, 98.8, 99.2)];
  // risk 2 (entry 100, stop 102): new stop = 101.6 + 0.1 = 101.7
  assert.ok(Math.abs(engulfTrailStop("sell", bars, T0, 2, 102, 99)! - 101.7) < 1e-9);
});

test("a candle that closed before the trade opened doesn't count", () => {
  const bars = [c(0, 101, 101.5, 99.5, 100), c(1, 99.8, 102.4, 99.6, 102)];
  assert.equal(engulfTrailStop("buy", bars, T0 + 2 * H + 60_000, 2, 98, 102.2), null);
});

test("trail study: the late trail leaves the stop alone until +1R; the default is unchanged", async () => {
  const { LATE_TRAIL, trailStop } = await import("./trailing.js");
  // Long at 100, risk 1, target 2R. At +0.5R today's rule goes to break-even; the late trail waits.
  assert.equal(trailStop("buy", 100, 1, 100.5, 99, 2), 100.05);
  assert.equal(trailStop("buy", 100, 1, 100.5, 99, 2, LATE_TRAIL), null);
  assert.equal(trailStop("buy", 100, 1, 101.5, 99, 2, LATE_TRAIL), trailStop("buy", 100, 1, 101.5, 99, 2));
  const { trailStudy } = await import("./pipeline.js");
  const x = (r: number, altR?: number) => ({ t: 0, side: "buy" as const, r, outcome: "trail" as const, bars: 1, altR });
  const s = trailStudy([x(0.05, 2), x(0.05, -1), x(1)])!;
  assert.equal(s.n, 2);
  assert.ok(Math.abs(s.diff - 0.45) < 1e-9);
  assert.equal(trailStudy([x(1)]), null);
});
