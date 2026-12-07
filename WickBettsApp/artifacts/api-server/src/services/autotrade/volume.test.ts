import { test } from "node:test";
import assert from "node:assert/strict";
import { barDelta, cvdSlope, relativeVolume, volumeBlocks, volumeConfluence, volumeProfile, type VBar } from "./volume.js";

const bar = (i: number, o: number, c: number, v: number, wick = 0.5): VBar => ({ t: i * 60_000, o, c, h: Math.max(o, c) + wick, l: Math.min(o, c) - wick, v });

test("profile finds the POC where volume traded and a 70% value area around it", () => {
  const bars: VBar[] = [];
  for (let i = 0; i < 60; i++) bars.push(bar(i, 100, 100.2, 50)); // heavy trade around 100
  for (let i = 60; i < 80; i++) bars.push(bar(i, 104, 104.2, 5));
  const p = volumeProfile(bars)!;
  assert.ok(p.poc >= 99.5 && p.poc <= 100.7, `poc ${p.poc}`); // inside the heavy range
  assert.ok(p.val <= p.poc && p.poc <= p.vah);
  assert.equal(volumeProfile(bars.map(({ v, ...b }) => b)), null);
});

test("delta from close location; CVD slope signs", () => {
  assert.ok(barDelta({ t: 0, o: 1, h: 2, l: 0, c: 2, v: 10 }) === 10);
  assert.ok(barDelta({ t: 0, o: 1, h: 2, l: 0, c: 0, v: 10 }) === -10);
  const up = Array.from({ length: 20 }, (_, i) => bar(i, 100 + i, 100.9 + i, 10, 0.05));
  assert.ok(cvdSlope(up)! > 0.5);
});

test("relative volume of the last bar", () => {
  const bars = Array.from({ length: 21 }, (_, i) => bar(i, 100, 100.1, i === 20 ? 30 : 10));
  assert.equal(relativeVolume(bars), 3);
});

test("confluence: breakout on volume above value with buyers backs a long, blocks a short", () => {
  const bars: VBar[] = [];
  for (let i = 0; i < 100; i++) bars.push(bar(i, 100, 100 + (i % 2 ? 0.2 : -0.2), 10));
  for (let i = 100; i < 119; i++) bars.push(bar(i, 100 + (i - 100) * 0.3, 100.25 + (i - 100) * 0.3, 12, 0.05));
  bars.push(bar(119, 106, 107.5, 40, 0.05));
  const long = volumeConfluence(bars, "buy");
  assert.ok(long.score! > 0.6, long.note);
  assert.equal(volumeBlocks(long), null);
  const short = volumeConfluence(bars, "sell");
  assert.ok(volumeBlocks(short), short.note);
  assert.equal(volumeConfluence(bars.map(({ v, ...b }) => b), "buy").score, null);
});
