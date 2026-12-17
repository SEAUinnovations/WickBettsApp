import { test } from "node:test";
import assert from "node:assert/strict";
import { SMA_BOUNCE_SPECS, evaluateSmaBounce, groupBars } from "./smaBounce.js";
import type { Bar } from "./strategy.js";

const H = 3_600_000;

/** A steady uptrend on 1H bars with a little noise (so ATR is real). */
function uptrend(n: number, step: number): Bar[] {
  const out: Bar[] = [];
  for (let i = 0; i < n; i++) {
    const c = 100 + i * step + (i % 2 ? 0.15 : -0.15);
    out.push({ t: i * H, o: c - 0.1, h: c + 0.35, l: c - 0.35, c });
  }
  return out;
}
const smaOf = (xs: number[], n: number) => xs.slice(-n).reduce((a, b) => a + b, 0) / n;
const mirror = (bars: Bar[]): Bar[] => bars.map((b) => ({ t: b.t, o: 400 - b.o, h: 400 - b.l, l: 400 - b.h, c: 400 - b.c }));

test("4 x 1H bars make one 4H bar, complete groups only", () => {
  const bars = uptrend(10, 0.1);
  const g = groupBars(bars, 4, H);
  assert.equal(g.length, 2);
  assert.equal(g[0]!.o, bars[0]!.o);
  assert.equal(g[0]!.c, bars[3]!.c);
  assert.equal(g[0]!.h, Math.max(...bars.slice(0, 4).map((b) => b.h)));
});

test("50 SMA (1H) bounce: tag and close back above, target 3R; short mirrors", () => {
  const bars = uptrend(160, 0.05);
  const level = smaOf(bars.map((b) => b.c), 50);
  const sig: Bar = { t: bars.length * H, o: level + 0.1, h: level + 0.55, l: level - 0.05, c: level + 0.5 };
  const idea = evaluateSmaBounce([...bars, sig], SMA_BOUNCE_SPECS.sma50_bounce_1h, H);
  assert.ok(idea, "expected a bounce");
  assert.equal(idea!.side, "buy");
  assert.ok(Math.abs(idea!.targetDistance! / idea!.stopDistance - 3) < 1e-9);
  const short = evaluateSmaBounce(mirror([...bars, sig]), SMA_BOUNCE_SPECS.sma50_bounce_1h, H);
  assert.equal(short?.side, "sell");
});

test("100 SMA (4H) bounce on 1H bars, target 4R", () => {
  const bars = uptrend(4 * 150, 0.02);
  const closes4 = groupBars(bars, 4, H).map((b) => b.c);
  const level = smaOf(closes4, 100);
  const sig: Bar = { t: bars.length * H, o: level + 0.1, h: level + 0.55, l: level - 0.05, c: level + 0.5 };
  const idea = evaluateSmaBounce([...bars, sig], SMA_BOUNCE_SPECS.sma100_bounce_4h, H);
  assert.ok(idea, "expected a 4H 100 SMA bounce");
  assert.ok(Math.abs(idea!.targetDistance! / idea!.stopDistance - 4) < 1e-9);
  assert.match(idea!.reason, /last line of defense/);
});

test("no signal without a touch, or when it closes through the average", () => {
  const bars = uptrend(160, 0.05);
  const last = bars[bars.length - 1]!;
  assert.equal(evaluateSmaBounce([...bars, { t: bars.length * H, o: last.c, h: last.c + 0.5, l: last.c - 0.1, c: last.c + 0.4 }], SMA_BOUNCE_SPECS.sma50_bounce_1h, H), null);
  const level = smaOf(bars.map((b) => b.c), 50);
  assert.equal(evaluateSmaBounce([...bars, { t: bars.length * H, o: level + 0.2, h: level + 0.3, l: level - 0.8, c: level - 0.5 }], SMA_BOUNCE_SPECS.sma50_bounce_1h, H), null);
});
