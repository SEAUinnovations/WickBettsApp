import { test } from "node:test";
import assert from "node:assert/strict";
import {
  blackoutAt,
  contextVerdict,
  easternOffsetHours,
  highImpactEvents,
  indexTrendScores,
  parseNewsRead,
  scoreAt,
  symbolView,
} from "./context.js";
import type { Bar } from "./strategy.js";

const H = 3_600_000;
const trendBars = (dir: 1 | -1, n = 260): Bar[] =>
  Array.from({ length: n }, (_, i) => {
    const c = 100 + dir * i * 0.1 + Math.sin(i) * 0.05;
    return { t: i * H, o: c, h: c + 0.1, l: c - 0.1, c };
  });

test("index agent scores an uptrend positive and a downtrend negative", () => {
  assert.ok(indexTrendScores(trendBars(1)).at(-1)! > 0.5);
  assert.ok(indexTrendScores(trendBars(-1)).at(-1)! < -0.5);
  assert.ok(Number.isNaN(indexTrendScores(trendBars(1, 100)).at(-1)!)); // not enough for EMA200
});

test("scoreAt uses only bars that had closed by t", () => {
  const bars = trendBars(1);
  const scores = bars.map((_, i) => i);
  assert.equal(scoreAt(bars, scores, H, 10 * H), 9); // bar 9 closes at 10H
  assert.equal(scoreAt(bars, scores, H, 10 * H - 1), 8);
  assert.equal(scoreAt(bars, scores, H, 0), null);
});

test("US Eastern offset follows DST", () => {
  assert.equal(easternOffsetHours(2026, 0, 15), 5);
  assert.equal(easternOffsetHours(2026, 6, 15), 4);
  assert.equal(easternOffsetHours(2026, 2, 8), 4); // DST starts 2nd Sunday of March 2026 = Mar 8
  assert.equal(easternOffsetHours(2026, 10, 1), 5); // ends 1st Sunday of Nov 2026 = Nov 1
});

test("calendar: NFP first Friday 08:30 ET, FOMC 14:00 ET, CPI moved off weekends", () => {
  const evs = highImpactEvents(Date.UTC(2026, 11, 1), Date.UTC(2026, 11, 31), ["2026-12-09"]);
  const nfp = evs.find((e) => e.name.includes("NFP"))!;
  assert.equal(new Date(nfp.at).toISOString(), "2026-12-04T13:30:00.000Z");
  const fomc = evs.find((e) => e.name.includes("FOMC"))!;
  assert.equal(new Date(fomc.at).toISOString(), "2026-12-09T19:00:00.000Z");
  const cpi = evs.find((e) => e.name.includes("CPI"))!;
  assert.equal(new Date(cpi.at).toISOString(), "2026-12-14T13:30:00.000Z"); // 12th is a Saturday → Monday
});

test("blackout window is 15 min before to 30 min after", () => {
  const evs = highImpactEvents(Date.UTC(2026, 11, 1), Date.UTC(2026, 11, 31), []);
  const nfp = evs[0].at;
  assert.ok(blackoutAt(nfp - 15 * 60_000, evs));
  assert.ok(blackoutAt(nfp + 30 * 60_000, evs));
  assert.equal(blackoutAt(nfp - 16 * 60_000, evs), null);
  assert.equal(blackoutAt(nfp + 31 * 60_000, evs), null);
});

test("news read is validated and clamped", () => {
  assert.equal(parseNewsRead({ equities: 0.5 }, 3), null);
  const n = parseNewsRead({ equities: 2, metals: -0.2, yenHaven: 0, summary: "x" }, 3)!;
  assert.equal(n.equities, 1);
});

test("coordinator: bullish indexes favor NAS100 longs, metals lean the other way", () => {
  const inp = { indexScores: { NAS100: 0.8, US30: 0.6, SPX500: 0.7 }, macroScore: 3, news: null, blackout: null };
  const nas = symbolView("NAS100", inp);
  assert.ok(nas.bias > 0.5);
  assert.ok(nas.confidence < 1); // news missing
  assert.ok(symbolView("XAUUSD", inp).bias < 0);
  assert.ok(symbolView("GBPJPY", inp).bias > 0);
});

test("context verdict: veto against, scale when neutral, full when aligned, block in blackout", () => {
  const v = (bias: number) => ({ bias, confidence: 1, drivers: [] });
  assert.equal(contextVerdict(v(0.6), "sell", null).ok, false);
  assert.equal(contextVerdict(v(-0.1), "buy", null).sizeMultiplier, 0.5);
  assert.equal(contextVerdict(v(0.1), "buy", null).sizeMultiplier, 0.75);
  assert.equal(contextVerdict(v(0.6), "buy", null).sizeMultiplier, 1);
  assert.equal(contextVerdict(v(0.6), "buy", { name: "NFP", at: 0, approximate: false }).ok, false);
});
