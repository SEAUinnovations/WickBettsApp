import { test } from "node:test";
import assert from "node:assert/strict";
import { maConfluence, maSeries, maStateAt, nearestSma, sma, smaGate, stackScore } from "./sma.js";
import type { Bar } from "./strategy.js";

const H = 3_600_000;
const bars = (n: number, f: (i: number) => number, tfMs = H): Bar[] =>
  Array.from({ length: n }, (_, i) => ({ t: i * tfMs, o: f(i), h: f(i) + 1, l: f(i) - 1, c: f(i) }));

test("sma", () => {
  assert.deepEqual(sma([1, 2, 3, 4], 2), [null, 1.5, 2.5, 3.5]);
  assert.deepEqual(sma([1, 2], 3), [null, null]);
});

test("stack score: full bull, full bear, mixed, missing", () => {
  assert.deepEqual(stackScore(110, 105, 100, 95), { score: 1, label: "bull stack" });
  assert.deepEqual(stackScore(90, 95, 100, 105), { score: -1, label: "bear stack" });
  assert.equal(stackScore(102, 105, 100, 95).label, "leaning bull"); // dipped under the 20 only
  assert.equal(stackScore(100, null, null, null).label, "not enough bars");
  assert.equal(stackScore(110, 105, 100, null).score, 1);
});

test("state as of a time uses only closed bars", () => {
  const s = maSeries("1H", bars(150, (i) => 100 + i));
  const st = maStateAt(s, 150 * H)!;
  assert.equal(st.close, 249);
  assert.equal(st.label, "bull stack");
  assert.equal(maStateAt(s, 149 * H + 1)!.close, 248); // last bar not closed yet
  assert.equal(maStateAt(s, 0), null);
});

test("confluence weights higher timeframes; gate blocks trades against the averages", () => {
  const up = (tf: "15m" | "1H" | "4H" | "1D") => maStateAt(maSeries(tf, bars(130, (i) => 100 + i, { "15m": 900_000, "1H": H, "4H": 4 * H, "1D": 24 * H }[tf])), 1e15)!;
  const down = (tf: "15m" | "1H" | "4H" | "1D") => maStateAt(maSeries(tf, bars(130, (i) => 300 - i, { "15m": 900_000, "1H": H, "4H": 4 * H, "1D": 24 * H }[tf])), 1e15)!;
  const allUp = maConfluence([up("15m"), up("1H"), up("4H"), up("1D")]);
  assert.equal(allUp.score, 1);
  assert.ok(smaGate(allUp, "buy").ok);
  assert.ok(!smaGate(allUp, "sell").ok);
  assert.match(smaGate(allUp, "sell").reason, /doesn't back a short/);
  // Short-term down, higher timeframes up: still net bullish.
  const mixed = maConfluence([down("15m"), down("1H"), up("4H"), up("1D")]);
  assert.ok(Math.abs(mixed.score - 0.2) < 1e-9);
  assert.ok(!smaGate(mixed, "buy").ok); // +0.20 < +0.25
  assert.ok(smaGate(mixed, "buy", 0.1).ok);
  // Too little history → not used, not blocked.
  const thin = maConfluence([up("15m"), null, null, null]);
  assert.ok(smaGate(thin, "sell").ok);
  assert.match(smaGate(thin, "sell").reason, /not enough history/);
});

test("nearest SMA for the trade plan", () => {
  assert.equal(nearestSma({ tf: "1H", close: 100.4, sma20: 103, sma50: 100, sma100: 95, score: 0.5, label: "x" }, 1), "price on the 50 SMA (1H)");
  assert.equal(nearestSma({ tf: "1H", close: 110, sma20: 103, sma50: 100, sma100: 95, score: 1, label: "x" }, 1), null);
});
