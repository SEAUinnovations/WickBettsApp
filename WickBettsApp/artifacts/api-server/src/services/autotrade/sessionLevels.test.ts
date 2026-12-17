import { test } from "node:test";
import assert from "node:assert/strict";
import { evaluateSessionRetest, sessionLevels, sessionsOf } from "./sessionLevels.js";
import type { Bar } from "./strategy.js";

const M5 = 300_000;
// 2026-12-15 05:00 UTC = 00:00 New York (EST).
const NY_MIDNIGHT = Date.UTC(2026, 11, 15, 5, 0, 0);

/** Flat-ish 5m bars in a 100–101 range for `hours` hours. */
function flat(from: number, hours: number): Bar[] {
  const out: Bar[] = [];
  for (let k = 0; k < hours * 12; k++) {
    const c = 100.5 + Math.sin(k / 3) * 0.3;
    out.push({ t: from + k * M5, o: c - 0.05, h: c + 0.2, l: c - 0.2, c });
  }
  return out;
}

test("sessions: Asia, London and New York with their open, high, low and close", () => {
  // 19:00 NY the day before through 12:00 NY: Asia (19–04), London (04–08... 03–08), New York.
  const bars = flat(NY_MIDNIGHT - 5 * 3_600_000, 17);
  const s = sessionsOf(bars, M5);
  assert.deepEqual(s.map((x) => x.session), ["asia", "london", "ny"]);
  assert.equal(s[0]!.complete, true);
  assert.equal(s[2]!.complete, false);
  assert.equal(s[0]!.open, bars[0]!.o);
  const lv = sessionLevels(s);
  assert.ok(lv.some((l) => l.label === "Asia high") && lv.some((l) => l.label === "London close"));
  assert.ok(!lv.some((l) => l.label.startsWith("New York")), "the running session isn't a level yet");
});

test("break & retest of the London high: long", () => {
  const bars = flat(NY_MIDNIGHT - 5 * 3_600_000, 14); // through 09:00 NY
  const londonHigh = Math.max(...sessionsOf(bars, M5).filter((s) => s.session === "london")[0]!.bars ? [sessionsOf(bars, M5).find((s) => s.session === "london")!.high] : [0]);
  let t = bars[bars.length - 1]!.t + M5;
  // Break: closes 0.4 above the level, then holds above for a few bars.
  bars.push({ t, o: londonHigh - 0.1, h: londonHigh + 0.5, l: londonHigh - 0.15, c: londonHigh + 0.4 });
  for (let k = 0; k < 4; k++) bars.push({ t: (t += M5), o: londonHigh + 0.4, h: londonHigh + 0.6, l: londonHigh + 0.25, c: londonHigh + 0.45 });
  // Retest: wicks to the level and closes back up.
  bars.push({ t: (t += M5), o: londonHigh + 0.12, h: londonHigh + 0.35, l: londonHigh - 0.02, c: londonHigh + 0.3 });
  const idea = evaluateSessionRetest(bars, M5);
  assert.ok(idea, "expected a retest entry");
  assert.equal(idea!.side, "buy");
  assert.match(idea!.reason, /high/);
});
