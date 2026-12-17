import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluateSmaEntry } from "./smaEntry.js";
import type { Bar } from "./strategy.js";

/** A rejection bar at the 20 SMA: low just under it, close 0.4 above (fixed-point on the SMA it moves). */
function rejectionBar(bars: Bar[]): Bar {
  const last = bars[bars.length - 1]!;
  let level = sma20(bars);
  for (let k = 0; k < 20; k++) level = sma20([...bars, { t: 0, o: 0, h: 0, l: 0, c: level + 0.4 }]);
  return { t: last.t + 300_000, o: level + 0.1, h: level + 0.5, l: level - 0.05, c: level + 0.4 };
}

/** A steady uptrend (+0.2 a bar, range 0.6), then a dip to the 20 SMA and a rejection bar. */
function uptrend(n = 80): Bar[] {
  const bars: Bar[] = [];
  for (let i = 0; i < n; i++) {
    const c = 100 + i * 0.2;
    bars.push({ t: i * 300_000, o: c - 0.1, h: c + 0.3, l: c - 0.3, c });
  }
  return bars;
}
const mirror = (bars: Bar[]): Bar[] => bars.map((b) => ({ t: b.t, o: 300 - b.o, h: 300 - b.l, l: 300 - b.h, c: 300 - b.c }));

function sma20(bars: Bar[]): number {
  return bars.slice(-20).reduce((s, b) => s + b.c, 0) / 20;
}

test("long: a pullback to the 20 SMA that closes back above it with a wick", () => {
  const bars = uptrend();
  const idea = evaluateSmaEntry([...bars, rejectionBar(bars)]);
  assert.ok(idea, "expected an entry");
  assert.equal(idea!.side, "buy");
  assert.ok(idea!.stopDistance > 0 && Math.abs(idea!.targetDistance! - idea!.stopDistance * 2) < 1e-9);
  assert.match(idea!.reason, /20 SMA|50 SMA/);
});

test("short: a rally into the SMA rejected in a downtrend (mirror)", () => {
  const bars = uptrend();
  const idea = evaluateSmaEntry(mirror([...bars, rejectionBar(bars)]));
  assert.ok(idea);
  assert.equal(idea!.side, "sell");
});

test("no entry: price never came back to the averages, or closed through them", () => {
  const bars = uptrend();
  const last = bars[bars.length - 1]!;
  // Extended bar far above the 20 SMA.
  assert.equal(evaluateSmaEntry([...bars, { t: last.t + 300_000, o: last.c, h: last.c + 0.6, l: last.c - 0.1, c: last.c + 0.5 }]), null);
  // Touched but closed below the 20 SMA and red: no rejection.
  const level = sma20(bars);
  assert.equal(evaluateSmaEntry([...bars, { t: last.t + 300_000, o: level + 0.3, h: level + 0.4, l: level - 0.8, c: level - 0.5 }]), null);
});
