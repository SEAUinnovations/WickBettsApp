import { test } from "node:test";
import assert from "node:assert/strict";
import type { Bar } from "../strategy.js";
import { chartSvg, rollUp } from "./chartImage.js";
import { PATTERN_BOOK, PATTERN_KEYS } from "./patternBook.js";
import { biasOf, checkPattern, overlaysFor, parseModel, remapToWindow, type CheckedPattern, type RawPattern } from "./patternCheck.js";
import { patternProbability, recordOf, resolveOutcome, TF_MS, type Tf } from "./patternStats.js";

const H4 = TF_MS["4H"];
const T0 = Date.UTC(2026, 6, 1);

/** Piecewise-linear closes through the knots, with a little wiggle. */
function path(knots: Array<[number, number]>, n: number): Bar[] {
  const bars: Bar[] = [];
  let prev = knots[0]![1];
  for (let i = 0; i < n; i++) {
    const k = knots.findIndex(([x]) => x >= i);
    const [x1, y1] = knots[Math.max(0, k - 1)]!;
    const [x2, y2] = knots[k < 0 ? knots.length - 1 : k]!;
    const c = (x2 === x1 ? y2 : y1 + ((y2 - y1) * (i - x1)) / (x2 - x1)) + Math.sin(i * 1.7) * 0.15;
    bars.push({ t: T0 + i * H4, o: prev, h: Math.max(prev, c) + 0.3, l: Math.min(prev, c) - 0.3, c });
    prev = c;
  }
  return bars;
}

// Inverse head & shoulders: shoulders ~100, head ~95, neckline 105, breakout near the end.
const ihs = path([[0, 110], [40, 100], [50, 105], [65, 95], [80, 105], [95, 100], [113, 104.6], [116, 106], [119, 106.5]], 120);
const raw: RawPattern = {
  tf: "4H",
  kind: "inverse_head_shoulders",
  side: "long",
  points: [
    { i: 40, price: 100, label: "left shoulder" },
    { i: 50, price: 105, label: "neck" },
    { i: 65, price: 95, label: "head" },
    { i: 80, price: 105, label: "neck" },
    { i: 95, price: 100, label: "right shoulder" },
  ],
  lines: [{ from: { i: 50, price: 105 }, to: { i: 80, price: 105 }, role: "neckline" }],
  breakout: 105,
  invalidation: 99.5,
  target: 115,
  confidence: 0.8,
  why: "clean inverse H&S",
};
const prob = (kind: keyof typeof PATTERN_BOOK, tf: Tf) => patternProbability(kind, tf, recordOf([]), recordOf([]));

test("every pattern is documented with its levels and a stated source for its odds", () => {
  assert.ok(PATTERN_KEYS.length >= 20);
  for (const k of PATTERN_KEYS) {
    const d = PATTERN_BOOK[k];
    assert.ok(d.name && d.confirm && d.target && d.invalidation && d.drawn, k);
    assert.ok(d.minPoints >= 2, k);
    assert.ok(prob(k, "1D").priorSource.length > 10, k);
  }
});

test("a real breakout of a pattern drawn on real candles passes the candle checks", () => {
  const c = checkPattern(raw, "XAUUSD", ihs, ihs, prob, [])!;
  assert.notEqual(c.status, "rejected");
  const ok = (s: string) => c.checks.find((k) => k.label.startsWith(s))?.ok;
  assert.equal(ok("points sit on the candles"), true);
  assert.equal(ok("invalidation, breakout and target in order"), true);
  assert.equal(ok("a close beyond 105"), true);
  assert.equal(ok("measured probability"), true); // 73% published prior
  assert.ok(Math.abs(c.prob.p - 0.73) < 1e-9);
  // Only 1:1.2 left from the last close, so it's watched, not confirmed: the entry is the breakout level.
  assert.equal(c.status, "watch");
  assert.equal(c.entry, 105);
  assert.ok(Math.abs(c.rr - (115 - 105) / (105 - 99.5)) < 1e-9);
  // Anchors keep their bar times for the 4H re-check.
  assert.equal(c.points[2]!.t, ihs[65]!.t);
});

test("made-up points, wrong side or levels out of order are rejected", () => {
  const offCandle = { ...raw, points: raw.points.map((p) => ({ ...p, price: p.price + 30 })) };
  assert.equal(checkPattern(offCandle, "XAUUSD", ihs, ihs, prob, [])!.status, "rejected");
  assert.equal(checkPattern({ ...raw, side: "short" }, "XAUUSD", ihs, ihs, prob, [])!.status, "rejected");
  assert.equal(checkPattern({ ...raw, target: 101 }, "XAUUSD", ihs, ihs, prob, [])!.status, "rejected");
  assert.equal(checkPattern({ ...raw, kind: "unicorn" }, "XAUUSD", ihs, ihs, prob, []), null);
});

test("no breakout yet → watched, not confirmed", () => {
  const early = ihs.slice(0, 100);
  const c = checkPattern(raw, "XAUUSD", early, early, prob, [])!;
  assert.equal(c.status, "watch");
  assert.equal(c.breakoutAt, null);
});

test("the other timeframe pointing the other way blocks confirmation", () => {
  const c = checkPattern(raw, "XAUUSD", ihs, ihs, prob, [{ side: "sell", status: "confirmed" }])!;
  assert.notEqual(c.status, "confirmed");
  assert.equal(c.checks.find((k) => k.label.startsWith("the other timeframe"))!.ok, false);
});

test("bias: daily counts more than 4H, watched patterns count less, coin flips nothing", () => {
  const base = checkPattern(raw, "XAUUSD", ihs, ihs, prob, [])!;
  const mk = (o: Partial<CheckedPattern>): CheckedPattern => ({ ...base, ...o });
  const daily = biasOf([mk({ tf: "1D", status: "confirmed" })]);
  const h4 = biasOf([mk({ tf: "4H", status: "confirmed" })]);
  const watch = biasOf([mk({ tf: "1D", status: "watch" })]);
  assert.equal(daily.side, "buy");
  assert.ok(daily.score > h4.score && h4.score > watch.score && watch.score > 0);
  assert.equal(daily.p, base.prob.p);
  assert.equal(biasOf([mk({ status: "confirmed", prob: { ...base.prob, p: 0.5 } })]).side, null);
  assert.equal(biasOf([mk({ status: "rejected" })]).side, null);
});

test("the 4H re-check finds a pattern's anchors in a newer window by time", () => {
  const c = checkPattern(raw, "XAUUSD", ihs.slice(0, 110), ihs.slice(0, 110), prob, [])!;
  const later = ihs.slice(6); // six new 4H bars later
  const r = remapToWindow(c, later)!;
  assert.deepEqual(r.points.map((p) => p.i), [34, 44, 59, 74, 89]);
  assert.equal(r.lines[0]!.from.i, 44);
  // Anchors scrolled out of the picture → dropped, not guessed.
  assert.equal(remapToWindow(c, ihs.slice(50)), null);
});

test("the model's answer is parsed defensively", () => {
  assert.deepEqual(parseModel(null), []);
  assert.deepEqual(parseModel({ patterns: "x" }), []);
  const out = parseModel({ patterns: [{ ...raw, breakout: "105", points: [{ i: "40.2", price: "100" }] }, { tf: "1W", kind: "rectangle", side: "long" }] });
  assert.equal(out.length, 1);
  assert.equal(out[0]!.breakout, 105);
  assert.deepEqual(out[0]!.points[0], { i: 40, price: 100, label: undefined });
});

test("drawn chart carries the pattern lines and entry / stop / target", () => {
  const c = checkPattern(raw, "XAUUSD", ihs, ihs, prob, [])!;
  const svg = chartSvg(ihs, { title: "XAUUSD · 4H", overlays: overlaysFor(c) });
  assert.match(svg, /neckline/);
  assert.match(svg, /TP 115/);
  assert.match(svg, /SL 99\.5/);
  assert.match(svg, /head/);
});

test("outcomes and odds: target or stop first, then a Beta blend with the published prior", () => {
  const after = [{ t: 0, o: 105, h: 106, l: 104, c: 105 }, { t: 1, o: 105, h: 116, l: 104, c: 115 }];
  assert.deepEqual(resolveOutcome("buy", 99.5, 115, after, 40), { outcome: "target", bars: 2 });
  assert.equal(resolveOutcome("buy", 104.5, 115, after, 40).outcome, "stop");
  assert.equal(resolveOutcome("buy", 90, 130, after, 40).outcome, "open");
  // 10 of our own trades at 30% pull the 73% prior halfway down.
  const rows = Array.from({ length: 10 }, (_, i) => ({ outcome: (i < 3 ? "target" : "stop") as "target" | "stop", baseline: 0.4 }));
  const p = patternProbability("inverse_head_shoulders", "1D", recordOf(rows), recordOf([]));
  assert.ok(Math.abs(p.p - 0.515) < 1e-9);
  assert.ok(Math.abs(p.edge! - 0.115) < 1e-9);
});

test("rollUp makes whole candles and drops the one still forming", () => {
  const hourly: Bar[] = Array.from({ length: 10 }, (_, i) => ({ t: T0 + i * 3_600_000, o: i, h: i + 1, l: i - 1, c: i + 0.5 }));
  const out = rollUp(hourly, H4, T0 + 10 * 3_600_000);
  assert.equal(out.length, 2);
  assert.deepEqual({ ...out[0], v: undefined }, { t: T0, o: 0, h: 4, l: -1, c: 3.5, v: undefined });
});

test("a breakout that has already run most of the way to its target is not confirmed (no late entries)", () => {
  // Target just above the last close: under 1:1.5 left from here.
  const late = checkPattern({ ...raw, target: 108 }, "XAUUSD", ihs, ihs, prob, [])!;
  assert.notEqual(late.status, "confirmed");
  assert.equal(late.checks.find((k) => k.label.startsWith("at least 1:1.5 left"))!.ok, false);
  const ok = checkPattern(raw, "XAUUSD", ihs, ihs, prob, [])!;
  assert.equal(ok.checks.find((k) => k.label.startsWith("at least 1:1.5 left"))!.ok, false); // 106.5 → 115 vs 99.5: 1:1.2
  const roomy = checkPattern({ ...raw, target: 120 }, "XAUUSD", ihs, ihs, prob, [])!;
  assert.equal(roomy.checks.find((k) => k.label.startsWith("at least 1:1.5 left"))!.ok, true);
});
