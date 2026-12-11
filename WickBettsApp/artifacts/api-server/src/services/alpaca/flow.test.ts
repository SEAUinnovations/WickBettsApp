import { test } from "node:test";
import assert from "node:assert/strict";
import { closePos, flowConfirms, slotRvol, type FlowBar } from "./flow.js";

// 09:50 ET on 2026-04-15 = 13:50 UTC (EDT, and every prior day in the test is EDT too).
const T = Date.UTC(2026, 3, 15, 13, 50);
const DAY = 86_400_000;
const priorDays = (v: number) => Array.from({ length: 10 }, (_, k) => ({ t: T - (10 - k) * DAY, o: 100, h: 101, l: 99, c: 100, v })) as FlowBar[];
// Other slots on those days trade far less (lunch), and must not count.
const lunch = Array.from({ length: 10 }, (_, k) => ({ t: T - (10 - k) * DAY + 3 * 3600_000, o: 100, h: 100.2, l: 99.8, c: 100, v: 1000 })) as FlowBar[];
const hist = [...priorDays(10_000), ...lunch].sort((a, b) => a.t - b.t);

test("relative volume against the same slot on prior days", () => {
  assert.equal(slotRvol(hist, { t: T, o: 100, h: 101, l: 99.5, c: 100.9, v: 15_000 }), 1.5);
  assert.equal(slotRvol(hist, { t: T, o: 100, h: 101, l: 99.5, c: 100.9 }), null); // no volume (index)
  assert.equal(slotRvol([], { t: T, o: 100, h: 101, l: 99.5, c: 100.9, v: 15_000 }), null); // no history
});

test("price action and volume decide; Greeks don't", () => {
  const strongUp = { t: T, o: 100, h: 101, l: 99.8, c: 100.9, v: 15_000 };
  assert.equal(closePos(strongUp) > 0.9, true);
  assert.equal(flowConfirms(hist, strongUp, "call").ok, true);
  // Same candle, thin volume: no.
  const thin = flowConfirms(hist, { ...strongUp, v: 9_000 }, "call");
  assert.equal(thin.ok, false);
  assert.match(thin.reason, /volume only 0.9×/);
  // Long upper wick (closed in the middle): no buyers holding it.
  const wick = flowConfirms(hist, { ...strongUp, c: 100.3 }, "call");
  assert.equal(wick.ok, false);
  assert.match(wick.reason, /no buyers/);
  // A put needs the close near the low.
  assert.equal(flowConfirms(hist, { t: T, o: 100, h: 100.2, l: 99, c: 99.1, v: 20_000 }, "put").ok, true);
  // No volume data (SPX): judged on the close alone.
  assert.equal(flowConfirms(hist, { t: T, o: 100, h: 101, l: 99.8, c: 100.9 }, "call").ok, true);
});
