import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluateLevelReversal, inAsia, LEVEL_REVERSAL } from "./levelReversal.js";
import { playbookByKey, simulateLane } from "./pipeline.js";
import type { Bar } from "./strategy.js";

const M5 = 300_000;

/**
 * Four days drifting down (1H downtrend), a shelf at 95 tested twice earlier (support),
 * then a 12-bar drop into 95 and a bar that closes back up off it. Ends at `end`.
 */
function setup(end: number, dir: 1 | -1 = 1): Bar[] {
  const bars: Bar[] = [];
  const n = 1100;
  const lvl = 100 - dir * 5;
  for (let k = 0; k < n; k++) {
    const t = end - (n - 1 - k) * M5;
    let c: number;
    if (k < 900) c = 100 - dir * (k / 900) * 3 + Math.sin(k / 9) * 0.3; // slow decline with chop
    else if (k < 1000) c = lvl + dir * (1.2 + Math.sin(k / 6) * 1.0); // ranges above the shelf, tags it
    else if (k < n - 13) c = lvl + dir * 2.5;
    else if (k < n - 1) c = lvl + dir * (2.5 - ((k - (n - 13)) / 12) * 2.45); // drop into the level
    else c = lvl + dir * 0.6; // closes back up
    const o = k === n - 1 ? lvl + dir * 0.1 : (bars.at(-1)?.c ?? c);
    const h = Math.max(o, c) + 0.15;
    const l = Math.min(o, c) - 0.15;
    bars.push({ t, o, h: k === n - 1 && dir === -1 ? lvl + 0.05 : h, l: k === n - 1 && dir === 1 ? lvl - 0.05 : l, c });
  }
  return bars;
}

test("Asia hours (UTC 00–07)", () => {
  assert.equal(inAsia(Date.parse("2026-12-15T02:00:00Z")), true);
  assert.equal(inAsia(Date.parse("2026-12-15T08:00:00Z")), false);
});

test("buys a drop into a key level against the 1H downtrend, in Asia, with a 3R target", () => {
  const idea = evaluateLevelReversal(setup(Date.parse("2026-12-15T02:00:00Z")));
  assert.ok(idea, "expected a long");
  assert.equal(idea!.side, "buy");
  assert.ok(Math.abs(idea!.targetDistance! - idea!.stopDistance * LEVEL_REVERSAL.rr) < 1e-9);
  assert.match(idea!.reason, /Asia level reversal/);
});

test("same chart outside Asia: no trade", () => {
  assert.equal(evaluateLevelReversal(setup(Date.parse("2026-12-15T14:00:00Z"))), null);
});

test("no trade when the bar doesn't close back off the level", () => {
  const bars = setup(Date.parse("2026-12-15T02:00:00Z"));
  const last = bars[bars.length - 1]!;
  bars[bars.length - 1] = { ...last, o: last.c, c: last.o - 0.05 };
  assert.equal(evaluateLevelReversal(bars), null);
});

test("the pipeline seeds and replays the lane", async () => {
  const pb = playbookByKey("asia_reversal_5m")!;
  assert.equal(pb.type, "level_reversal");
  const trades = await simulateLane(setup(Date.parse("2026-12-15T02:00:00Z")).concat([]), pb, { spread: 0.02, symbol: "XAUUSD" });
  assert.ok(Array.isArray(trades));
});

test("key-level reversal (any session): the same chart trades in New York too", () => {
  const ny = Date.parse("2026-12-15T14:00:00Z");
  assert.equal(evaluateLevelReversal(setup(ny)), null, "the Asia playbook stays Asia-only");
  const idea = evaluateLevelReversal(setup(ny), { anySession: true });
  assert.ok(idea, "expected a long in New York");
  assert.equal(idea!.side, "buy");
  assert.match(idea!.reason, /Key-level reversal/);
  assert.ok(playbookByKey("reversal_5m") && playbookByKey("reversal_15m"));
});
