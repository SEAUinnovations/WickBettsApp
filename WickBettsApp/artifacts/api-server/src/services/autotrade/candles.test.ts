import { test } from "node:test";
import assert from "node:assert/strict";
import { CANDLE_BOOK, candleTag, evaluateCandleConfluence, readCandlesAt, shapesAt } from "./candles.js";
import type { Bar } from "./strategy.js";

const bar = (t: number, o: number, h: number, l: number, c: number, v = 1000) => ({ t: t * 60_000, o, h, l, c, v });

test("the book: every pattern has a meaning, a bias and a size", () => {
  for (const [k, d] of Object.entries(CANDLE_BOOK)) {
    assert.ok(d.meaning.length > 30, k);
    assert.ok([1, 2, 3].includes(d.bars), k);
    assert.ok(d.reliability > 0 && d.reliability < 1, k);
  }
  assert.ok(Object.keys(CANDLE_BOOK).length >= 24);
});

test("shapes: hammer vs hanging man depends on the move into it", () => {
  const bars: Bar[] = [bar(0, 99.5, 100.2, 97, 100)];
  assert.ok(shapesAt(bars, 0, -2, 2).includes("hammer"));
  assert.ok(shapesAt(bars, 0, 2, 2).includes("hanging_man"));
  const star: Bar[] = [bar(0, 100.4, 103, 99.9, 100)];
  assert.ok(shapesAt(star, 0, 2, 2).includes("shooting_star"));
});

test("shapes: engulfing, harami, morning star", () => {
  const eng: Bar[] = [bar(0, 101, 101.2, 99.8, 100), bar(1, 99.9, 102, 99.7, 101.5)];
  assert.ok(shapesAt(eng, 1, -2, 1.5).includes("bull_engulfing"));
  const har: Bar[] = [bar(0, 100, 100.1, 97.9, 98), bar(1, 98.5, 99, 98.2, 98.8)];
  assert.ok(shapesAt(har, 1, -2, 1.5).includes("bull_harami"));
  const ms: Bar[] = [bar(0, 102, 102.1, 99.9, 100), bar(1, 99.8, 100, 99.4, 99.7), bar(2, 99.9, 101.8, 99.8, 101.6)];
  assert.ok(shapesAt(ms, 2, -2, 1.5).includes("morning_star"));
});

/** A selloff into a level that held twice before, then a hammer and a confirming candle. */
function selloffIntoSupport(): Array<Bar & { v: number }> {
  const out: Array<Bar & { v: number }> = [];
  let t = 0;
  let p = 100;
  // Range 95–105 for a while, touching 95 twice (support).
  for (let k = 0; k < 3; k++) {
    for (let i = 0; i < 10; i++, t++) { const o = p; p -= 1; out.push(bar(t, o, o + 0.3, p - 0.3, p)); }
    for (let i = 0; i < 10; i++, t++) { const o = p; p += 1; out.push(bar(t, o, p + 0.3, o - 0.3, p)); }
  }
  // Selloff back to 95.
  for (let i = 0; i < 10; i++, t++) { const o = p; p -= 1; out.push(bar(t, o, o + 0.3, p - 0.3, p)); }
  // Hammer at 95 on volume, then a confirming green candle.
  out.push(bar(t++, 94.7, 95.35, 92.6, 95.2, 2500));
  out.push(bar(t++, 95.2, 96.8, 95.1, 96.6, 1800));
  return out;
}

test("context: hammer after a selloff at support is in context; the playbook fires when confirmed", () => {
  const bars = selloffIntoSupport();
  const reads = readCandlesAt(bars, bars.length - 2);
  const h = reads.find((r) => r.key === "hammer");
  assert.ok(h, "hammer found");
  assert.equal(h!.inContext, true);
  assert.ok(h!.context.level, "at a level");
  assert.ok(h!.context.trendAtr < -1);
  const idea = evaluateCandleConfluence(bars)!;
  assert.equal(idea.side, "buy");
  assert.ok(idea.stopDistance > 0);
  assert.match(idea.reason, /Hammer after a .* drop, (long rejecting wick, )?at .*confirmed/);
  assert.equal(candleTag(bars.slice(0, -1), "buy"), true);
  assert.equal(candleTag(bars.slice(0, -1), "sell"), false);
});

test("no confirmation, no trade; same shape mid-range is not in context", () => {
  const bars = selloffIntoSupport();
  bars[bars.length - 1] = bar(999, 95.2, 95.4, 94.5, 94.7);
  assert.equal(evaluateCandleConfluence(bars), null);
  // A hammer after a rally (hanging man shape) in thin air: not in context.
  const up: Array<Bar & { v: number }> = [];
  let p = 100;
  for (let i = 0; i < 60; i++) { const o = p; p += 0.5; up.push(bar(i, o, p + 0.1, o - 0.1, p)); }
  up.push(bar(60, p, p + 0.05, p - 1.6, p - 0.05));
  const reads = readCandlesAt(up, up.length - 1).filter((r) => r.inContext && r.bias > 0);
  assert.equal(reads.length, 0);
});

test("liquidity grab: a long lower wick runs a swing low and closes back above it", async () => {
  const { readSweepAt, readCandlesAt, evaluateLiquidityGrab } = await import("./candles.js");
  const bars: Array<{ t: number; o: number; h: number; l: number; c: number; v: number }> = [];
  let t = 0;
  const push = (o: number, c: number, h = Math.max(o, c) + 0.3, l = Math.min(o, c) - 0.3) => bars.push({ t: (t += 300_000), o, h, l, c, v: 100 });
  // Range, then a drift down to a swing low at ~95, a bounce, then back down toward it.
  for (let i = 0; i < 70; i++) push(100 + Math.sin(i / 3), 100 + Math.sin((i + 1) / 3));
  for (let i = 0; i < 8; i++) push(100 - i * 0.6, 99.4 - i * 0.6); // down to ~95.2
  push(95.2, 95.4, 95.6, 94.6); // swing low 94.6
  for (let i = 0; i < 5; i++) push(95.4 + i * 0.4, 95.8 + i * 0.4); // bounce
  for (let i = 0; i < 6; i++) push(97.4 - i * 0.35, 97.05 - i * 0.35); // back down to ~95.3
  // The grab: wick to 94.2 (through 94.9), closes 95.6, small body.
  push(95.35, 95.6, 95.7, 94.2);
  const i = bars.length - 1;
  const sw = readSweepAt(bars, i, 1);
  assert.ok(sw, "sweep found");
  assert.equal(sw!.bias, 1);
  assert.equal(sw!.pool, 94.6);
  const reads = readCandlesAt(bars, i);
  const grab = reads.find((r) => r.key === "liquidity_grab_bull");
  assert.ok(grab, "read as a liquidity grab");
  assert.match(grab!.why, /swing low 94\.6/);
  const idea = evaluateLiquidityGrab(bars);
  assert.equal(grab!.inContext, true, grab!.why + " score " + grab!.score);
  assert.ok(idea, "the playbook fires on the grab's close");
  assert.equal(idea!.side, "buy");
  assert.ok(idea!.stopDistance > 0);
  // Not a grab when the close stays below the pool.
  bars[i] = { ...bars[i]!, c: 94.4, o: 94.5 };
  assert.equal(readSweepAt(bars, i, 1), null);
});
