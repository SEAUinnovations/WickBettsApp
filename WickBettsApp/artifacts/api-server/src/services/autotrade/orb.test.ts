import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluateOrbRetest, openingRange, sessionOpenAt } from "./orb.js";
import type { Bar } from "./strategy.js";

const M5 = 300_000;
// Wed 2026-12-02: NY is UTC-5, so 09:30 ET = 14:30 UTC. London (UTC+0) 08:00 = 08:00 UTC.
const NY_OPEN = Date.UTC(2026, 11, 2, 14, 30);

test("session opens follow each market's local time and DST", () => {
  assert.equal(sessionOpenAt("NAS100", NY_OPEN + 60 * 60_000), NY_OPEN);
  assert.equal(sessionOpenAt("XAUUSD", Date.UTC(2026, 11, 2, 9, 0)), Date.UTC(2026, 11, 2, 8, 0));
  // July: New York is UTC-4 → 13:30 UTC.
  assert.equal(sessionOpenAt("US30", Date.UTC(2026, 6, 15, 15, 0)), Date.UTC(2026, 6, 15, 13, 30));
  // Saturday → falls back to Friday's open.
  assert.equal(sessionOpenAt("NAS100", Date.UTC(2026, 11, 5, 15, 0)), Date.UTC(2026, 11, 4, 14, 30));
});

/** Quiet pre-market, 30m range 100–102, big breakout candle, drift, retest of 102, hold. */
function day(retestLow: number, breakSize: number): Bar[] {
  const bars: Bar[] = [];
  let t = NY_OPEN - 40 * M5;
  const push = (o: number, h: number, l: number, c: number) => {
    bars.push({ t, o, h, l, c });
    t += M5;
  };
  for (let i = 0; i < 40; i++) push(101, 101.4, 100.6, 101); // pre-market, ATR ≈ 0.8
  for (let i = 0; i < 6; i++) push(101, 102, 100, 101); // opening range 100–102
  push(101.8, 101.9 + breakSize, 101.7, 101.8 + breakSize); // displacement break
  push(103.5, 104, 103.2, 103.8);
  push(103.8, 104.1, 103, 103.2);
  push(103.2, 103.3, retestLow, 102.6); // retest candle (the signal bar)
  return bars;
}

test("opening range is the first 30 minutes", () => {
  const or = openingRange(day(102.05, 1.8), NY_OPEN);
  assert.deepEqual(or && [or.low, or.high], [100, 102]);
});

test("big-candle break then a retest that holds gives a long", () => {
  const idea = evaluateOrbRetest(day(102.05, 1.8), "NAS100");
  assert.ok(idea, "signal");
  assert.equal(idea!.side, "buy");
  assert.ok(idea!.targetDistance! >= 2 * idea!.stopDistance);
});

test("no signal on a small drift through the range, or a failed retest", () => {
  assert.equal(evaluateOrbRetest(day(102.05, 0.2), "NAS100"), null, "no displacement");
  assert.equal(evaluateOrbRetest(day(101.2, 1.8), "NAS100"), null, "retest broke back inside");
});

test("no signal outside the session window", () => {
  const bars = day(102.05, 1.8).map((b) => ({ ...b, t: b.t + 6 * 3_600_000 }));
  assert.equal(evaluateOrbRetest(bars, "NAS100"), null);
});

test("1-hour opening range uses the first 60 minutes", async () => {
  const { orbParams } = await import("./pipeline.js");
  const p = orbParams(60);
  assert.equal(p.rangeMinutes, 60);
  assert.equal(orbParams(15).rangeMinutes, 15);
  const bars = day(102.05, 1.8);
  // With a 60-minute range the 30-minute test day hasn't finished its range: no signal.
  assert.equal(evaluateOrbRetest(bars, "NAS100", p), null);
});
