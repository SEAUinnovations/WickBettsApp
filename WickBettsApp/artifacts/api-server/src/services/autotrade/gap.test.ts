import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluateGapFill, evaluateGapGo, gapTag, readGap } from "./gap.js";
import type { Bar } from "./strategy.js";

const FIVE = 300_000;
// Tue Dec 15 2026 09:30 ET = 14:30 UTC; Wed Dec 16 09:30 ET = 14:30 UTC.
const PREV_OPEN = Date.UTC(2026, 11, 15, 14, 30);
const OPEN = Date.UTC(2026, 11, 16, 14, 30);

const bar = (t: number, o: number, c: number, wick = 3): Bar => ({ t, o, h: Math.max(o, c) + wick, l: Math.min(o, c) - wick, c });

/** Prior session ranging 21000–21200, closing 21100; overnight drift down; today's 09:30 open at `openPx`. */
function history(openPx: number): Bar[] {
  const out: Bar[] = [];
  for (let t = PREV_OPEN - 60 * FIVE; t < PREV_OPEN + 78 * FIVE; t += FIVE) {
    const k = (t - PREV_OPEN) / FIVE;
    const mid = 21100 + 100 * Math.sin(k / 6);
    out.push(bar(t, mid - 2, mid + 2));
  }
  out[out.length - 1] = bar(PREV_OPEN + 77 * FIVE, 21098, 21100);
  // Overnight: walk from 21100 to the open price.
  const steps = (OPEN - (PREV_OPEN + 78 * FIVE)) / FIVE;
  for (let i = 0; i < steps; i++) {
    const p0 = 21100 + ((openPx - 21100) * i) / steps;
    const p1 = 21100 + ((openPx - 21100) * (i + 1)) / steps;
    out.push(bar(PREV_OPEN + 78 * FIVE + i * FIVE, p0, p1, 2));
  }
  return out;
}

test("gap down that fails: long back through the opening range high, target the prior close", () => {
  const bars = history(21000); // 100 down = 50% of the prior range
  // Opening range (3 bars): drives lower to 20960.
  bars.push(bar(OPEN, 21000, 20980), bar(OPEN + FIVE, 20980, 20965), bar(OPEN + 2 * FIVE, 20965, 20975));
  // Chop under the range high (~21003).
  bars.push(bar(OPEN + 3 * FIVE, 20975, 20985), bar(OPEN + 4 * FIVE, 20985, 20990));
  const g = readGap(bars, "NAS100");
  assert.ok(g);
  assert.equal(g.dir, "down");
  assert.equal(g.prevClose, 21100);
  assert.equal(gapTag(bars, "buy", "NAS100"), true);
  assert.equal(gapTag(bars, "sell", "NAS100"), false);
  assert.equal(evaluateGapFill(bars, "NAS100"), null, "no close back through the range yet");
  // A strong candle closes above the opening range high.
  bars.push(bar(OPEN + 5 * FIVE, 20990, 21012, 2));
  const idea = evaluateGapFill(bars, "NAS100");
  assert.ok(idea);
  assert.equal(idea.side, "buy");
  assert.equal(idea.targetDistance, 21100 - 21012);
  assert.ok(idea.stopDistance < idea.targetDistance! / 1.5);
  assert.equal(evaluateGapGo(bars, "NAS100"), null, "the gap is not going");
  // Only the first close through fires.
  bars.push(bar(OPEN + 6 * FIVE, 21012, 21020, 2));
  assert.equal(evaluateGapFill(bars, "NAS100"), null);
});

test("gap up that holds: gap & go long on the opening range break", () => {
  const bars = history(21200);
  bars.push(bar(OPEN, 21200, 21210), bar(OPEN + FIVE, 21210, 21205), bar(OPEN + 2 * FIVE, 21205, 21212));
  bars.push(bar(OPEN + 3 * FIVE, 21212, 21228, 2));
  const idea = evaluateGapGo(bars, "NAS100");
  assert.ok(idea);
  assert.equal(idea.side, "buy");
  assert.equal(idea.targetDistance, 2 * idea.stopDistance);
});

test("no gap reads off the indices, outside the session, or for a tiny gap", () => {
  const bars = history(21000);
  bars.push(bar(OPEN, 21000, 20990));
  assert.equal(readGap(bars, "EURUSD"), null);
  assert.equal(readGap(history(21095).concat(bar(OPEN, 21095, 21090)), "NAS100"), null, "5 points = 2.5% of the range");
  assert.equal(readGap(bars.filter((b) => b.t < OPEN), "NAS100"), null, "before the open");
});
