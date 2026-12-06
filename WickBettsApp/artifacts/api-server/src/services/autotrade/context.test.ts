import { test } from "node:test";
import assert from "node:assert/strict";
import {
  blackoutAt,
  contextVerdict,
  easternOffsetHours,
  highImpactEvents,
  indexTrendScores,
  dollarScores,
  intermarketVeto,
  parseNewsRead,
  ratesScores,
  scoreAt,
  symbolView,
  vixLevelScore,
  vixScores,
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

test("calendar: official December 2026 dates (jobs Fri 4th, Fed Wed 9th 14:00 ET, CPI Thu 10th)", () => {
  const evs = highImpactEvents(Date.UTC(2026, 11, 1), Date.UTC(2026, 11, 31));
  const at = (prefix: string) => new Date(evs.find((e) => e.name.startsWith(prefix))!.at).toISOString();
  assert.equal(at("US jobs"), "2026-12-04T13:30:00.000Z");
  assert.equal(at("FOMC"), "2026-12-09T19:00:00.000Z");
  assert.equal(at("US CPI"), "2026-12-10T13:30:00.000Z");
  assert.equal(at("US retail"), "2026-12-16T13:30:00.000Z");
  assert.equal(at("Bank of England"), "2026-12-17T12:00:00.000Z");
  assert.equal(at("Bank of Japan"), "2026-12-18T03:00:00.000Z");
  assert.ok(evs.every((e) => !e.name.startsWith("US CPI") || !e.approximate));
});

test("blackout windows depend on the event and the instrument", () => {
  const evs = highImpactEvents(Date.UTC(2026, 11, 1), Date.UTC(2026, 11, 31));
  const nfp = evs.find((e) => e.name.startsWith("US jobs"))!.at;
  assert.ok(blackoutAt(nfp - 15 * 60_000, evs, "XAUUSD"));
  assert.ok(blackoutAt(nfp + 30 * 60_000, evs, "NAS100"));
  assert.equal(blackoutAt(nfp - 16 * 60_000, evs, "XAUUSD"), null);
  assert.equal(blackoutAt(nfp + 31 * 60_000, evs, "XAUUSD"), null);
  const fomc = evs.find((e) => e.name.startsWith("FOMC"))!.at;
  assert.ok(blackoutAt(fomc + 80 * 60_000, evs, "SPX500")); // press conference still running
  const boj = evs.find((e) => e.name.startsWith("Bank of Japan"))!.at;
  assert.ok(blackoutAt(boj, evs, "GBPJPY"));
  assert.equal(blackoutAt(boj, evs, "XAUUSD"), null); // BoJ doesn't block gold
});

test("news read is validated and clamped", () => {
  assert.equal(parseNewsRead({ equities: 0.5 }, 3), null);
  const n = parseNewsRead({ equities: 2, metals: -0.2, yenHaven: 0, summary: "x" }, 3)!;
  assert.equal(n.equities, 1);
});

test("coordinator: bullish indexes favor NAS100 longs, metals lean the other way", () => {
  const inp = { indexScores: { NAS100: 0.8, US30: 0.6, SPX500: 0.7 }, macroScore: 3, news: null, intermarket: null, blackout: null };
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
  assert.equal(contextVerdict(v(0.6), "buy", { id: "nfp-test", name: "NFP", at: 0, impact: "high", scope: "all", approximate: false, beforeMs: 0, afterMs: 0 }).ok, false);
});

// ── Intermarket rules ────────────────────────────────────────────────────────

const hourly = (closes: number[]): Bar[] => closes.map((c, i) => ({ t: i * H, o: c, h: c, l: c, c }));
const neutral = { indexScores: {}, macroScore: null, news: null, blackout: null };

test("VIX level: calm is bullish for stocks, fear is bearish", () => {
  assert.ok(vixLevelScore(13) > 0.3);
  assert.equal(vixLevelScore(18), 0);
  assert.ok(vixLevelScore(25) < -0.5);
  assert.equal(vixLevelScore(40), -1);
});

test("VIX spiking 20% in a day scores strongly bearish; VIX falling at a low level scores bullish", () => {
  const spike = vixScores(hourly([...Array(30).fill(18), ...Array(24).fill(18), 21.6])).at(-1)!;
  assert.ok(spike < -0.6, `spike ${spike}`);
  const calm = vixScores(hourly([...Array(30).fill(16), 15.5, 15, 14.5, ...Array(22).fill(14.2)])).at(-1)!;
  assert.ok(calm > 0.3, `calm ${calm}`);
});

test("dollar and yield trend scores follow direction", () => {
  const up = Array.from({ length: 200 }, (_, i) => 100 + i * 0.01);
  const down = Array.from({ length: 200 }, (_, i) => 100 - i * 0.01);
  assert.ok(dollarScores(hourly(up)).at(-1)! > 0.5);
  assert.ok(dollarScores(hourly(down)).at(-1)! < -0.5);
  const yieldsUp = Array.from({ length: 200 }, (_, i) => 4 + i * 0.002); // +24 bps over 120h
  assert.ok(ratesScores(hourly(yieldsUp)).at(-1)! > 0.5);
});

test("rule: high/rising VIX pushes the indexes down, falling VIX pushes them up", () => {
  const fear = symbolView("NAS100", { ...neutral, intermarket: { vix: -0.9, dollar: null, rates: null } });
  const calm = symbolView("SPX500", { ...neutral, intermarket: { vix: 0.6, dollar: null, rates: null } });
  assert.ok(fear.bias < -0.5);
  assert.ok(calm.bias > 0.3);
  assert.equal(contextVerdict(fear, "buy", null).ok, false);
});

test("rule: dollar down lifts gold and silver, dollar up weighs on them", () => {
  const weakDollar = { ...neutral, intermarket: { vix: null, dollar: -0.8, rates: null } };
  const strongDollar = { ...neutral, intermarket: { vix: null, dollar: 0.8, rates: null } };
  assert.ok(symbolView("XAUUSD", weakDollar).bias > 0.5);
  assert.ok(symbolView("XAGUSD", weakDollar).bias > 0.5);
  assert.ok(symbolView("XAUUSD", strongDollar).bias < -0.5);
  assert.equal(contextVerdict(symbolView("XAUUSD", strongDollar), "buy", null).ok, false);
});

test("rule: rising yields weigh on the Nasdaq more than the Dow, and on gold", () => {
  const inp = { ...neutral, indexScores: { NAS100: 0.2, US30: 0.2, SPX500: 0.2 }, intermarket: { vix: null, dollar: null, rates: 1 } };
  assert.ok(symbolView("NAS100", inp).bias < symbolView("US30", inp).bias);
  assert.ok(symbolView("XAUUSD", inp).bias < 0);
  assert.ok(symbolView("GBPJPY", inp).bias > 0);
});

test("hard rules: VIX fear blocks index buys, strong dollar blocks metal buys", () => {
  assert.match(intermarketVeto("NAS100", "buy", { vix: -0.8, dollar: null, rates: null })!, /VIX/);
  assert.equal(intermarketVeto("NAS100", "sell", { vix: -0.8, dollar: null, rates: null }), null);
  assert.match(intermarketVeto("US30", "sell", { vix: 0.6, dollar: null, rates: null })!, /VIX/);
  assert.match(intermarketVeto("XAUUSD", "buy", { vix: null, dollar: 0.8, rates: null })!, /Dollar/);
  assert.match(intermarketVeto("XAGUSD", "sell", { vix: null, dollar: -0.8, rates: null })!, /Dollar/);
  assert.equal(intermarketVeto("GBPJPY", "buy", { vix: -1, dollar: 1, rates: 1 }), null);
  assert.equal(intermarketVeto("XAUUSD", "buy", null), null);
});
