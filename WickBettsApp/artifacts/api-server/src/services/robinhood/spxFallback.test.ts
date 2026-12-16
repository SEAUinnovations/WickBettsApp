import { test } from "node:test";
import assert from "node:assert/strict";
import { rangeMs, realizedVolBars, scaleBars } from "./spxFallback.js";

test("SPX fallback: ranges, SPY×10 bars, realized-vol VIX", () => {
  assert.equal(rangeMs("60d"), 60 * 86_400_000);
  assert.equal(rangeMs("1d"), 4 * 86_400_000, "today's session: reaches past a weekend");
  assert.equal(rangeMs("6mo"), 186 * 86_400_000);
  assert.deepEqual(scaleBars([{ t: 1, o: 680, h: 681, l: 679.5, c: 680.25 }], 10), [{ t: 1, o: 6800, h: 6810, l: 6795, c: 6802.5 }]);
  const daily = Array.from({ length: 30 }, (_, i) => ({ t: i, o: 0, h: 0, l: 0, c: 600 * (i % 2 ? 1.01 : 1) }));
  const v = realizedVolBars(daily);
  assert.equal(v.length, 10);
  assert.ok(v[0]!.c > 10 && v[0]!.c < 30, `≈16 vol for ±1% daily swings, got ${v[0]!.c}`);
});
