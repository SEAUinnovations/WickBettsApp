import { test } from "node:test";
import assert from "node:assert/strict";
import { SECTOR_GROUPS, TOP25_NASDAQ, buildSectorGroups, changePct, classifyTicker, cohesion, groupStats, rankTopByMarketCap, tickerSetup, underlyingPlan } from "./sectors.js";
import type { Bar } from "./strategy.js";

const D = 86_400_000;
const T0 = Date.UTC(2026, 5, 1);

function noise(n: number, seed: number): number[] {
  let x = seed;
  return Array.from({ length: n }, () => {
    x = (x * 16807) % 2147483647;
    return x / 2147483647 - 0.5;
  });
}
/** Daily bars from a list of daily % returns. */
function daily(rets: number[], start = 100): Bar[] {
  let p = start;
  return rets.map((r, i) => {
    const o = p;
    p *= 1 + r / 100;
    return { t: T0 + i * D, o, h: Math.max(o, p) * 1.003, l: Math.min(o, p) * 0.997, c: p };
  });
}

const N = 120;
const market = noise(N, 7).map((x) => x * 1.0); // VOO: noisy, flat
const semisCommon = noise(N, 13);

function universe(semisDrift: number, finDrift: number) {
  const bars: Record<string, Bar[]> = { VOO: daily(market) };
  const semis = SECTOR_GROUPS.find((g) => g.id === "semis")!;
  semis.members.forEach((t, k) => {
    const own = noise(N, 100 + k);
    bars[t] = daily(market.map((m, i) => m + semisCommon[i] * 2 + own[i] * 0.5 + semisDrift));
  });
  bars.SMH = daily(market.map((m, i) => m + semisCommon[i] * 2 + semisDrift));
  bars.XLF = daily(market.map((m, i) => m * 0.8 + finDrift));
  return bars;
}

test("changePct and cohesion basics", () => {
  const b = daily([0, 10, 10]);
  assert.ok(Math.abs(changePct(b, 2)! - 21) < 1e-9);
  const a = daily(noise(40, 1));
  assert.ok(cohesion([a, a, a])! > 0.99);
  assert.ok(Math.abs(cohesion([daily(noise(40, 1)), daily(noise(40, 2)), daily(noise(40, 3))])!) < 0.4);
});

test("semis leading as a tight group, financials lagging", () => {
  const bars = universe(0.6, -0.4);
  const semis = groupStats(SECTOR_GROUPS.find((g) => g.id === "semis")!, bars)!;
  assert.equal(semis.status, "Leading");
  assert.ok(semis.rs20d! > 5);
  assert.ok(semis.cohesion! > 0.6, `cohesion ${semis.cohesion}`);
  assert.match(semis.note, /together/);
  const fin = groupStats(SECTOR_GROUPS.find((g) => g.id === "financials")!, bars)!;
  assert.equal(fin.status, "Lagging");
  assert.equal(fin.cohesion, null); // ETF-only group
});

test("call setups on semis while they lead; none on a lagging name", () => {
  // A steady (not parabolic) semis uptrend so RSI stays in the 45–70 call window.
  const bars = universe(0.15, -0.4);
  const semis = groupStats(SECTOR_GROUPS.find((g) => g.id === "semis")!, bars)!;
  assert.ok(semis.score > 0.35, `semis score ${semis.score}`);
  for (const t of ["NVDA", "AVGO", "ASML", "SMH"]) {
    const setup = tickerSetup(t, bars[t], bars.VOO, semis, "Long");
    assert.ok(setup, `expected a call setup on ${t}`);
    assert.ok(setup.score > 0.3);
    assert.ok(setup.reasons.some((r) => r.includes("Semiconductors")));
    const plan = underlyingPlan(setup);
    assert.ok(plan.target > setup.price && plan.stop < setup.price);
    assert.ok(setup.price - plan.stop <= 2.5 * setup.atr + 1e-9);
    assert.equal(tickerSetup(t, bars[t], bars.VOO, semis, "Short"), null);
  }
  const fin = groupStats(SECTOR_GROUPS.find((g) => g.id === "financials")!, bars)!;
  assert.equal(tickerSetup("XLF", bars.XLF, bars.VOO, fin, "Long"), null);
});

test("an overbought name (RSI > 70) gets no call even in a leading sector", () => {
  const bars = universe(0.6, -0.4);
  const semis = groupStats(SECTOR_GROUPS.find((g) => g.id === "semis")!, bars)!;
  assert.equal(tickerSetup("SMH", bars.SMH, bars.VOO, semis, "Long"), null);
});

test("put plan mirrors the call plan", () => {
  const plan = underlyingPlan({
    ticker: "X", groupId: null, direction: "Short", price: 100, score: 0.5, rs5d: -2, rsi: 40, atr: 2,
    support: 90, resistance: 103, reasons: [],
  });
  assert.equal(plan.target, 90);
  assert.equal(plan.stop, 103);
});

test("universe is the top 25 Nasdaq names", () => {
  assert.equal(TOP25_NASDAQ.length, 25);
  assert.equal(new Set(TOP25_NASDAQ).size, 25);
});

test("dynamic top 25: ranks members by market cap, folds share classes, classifies sectors", () => {
  const members = ["NVDA", "MSFT", "AAPL", "GOOGL", "GOOG", "XYZQ", "NEWSEMI", ...Array.from({ length: 30 }, (_, i) => `T${i}`)];
  const rows = [
    { symbol: "NVDA", marketCap: 5e12, industry: "Semiconductors" },
    { symbol: "MSFT", marketCap: 4e12, industry: "Computer Software: Prepackaged Software" },
    { symbol: "AAPL", marketCap: 3.9e12, industry: "Computer Manufacturing" },
    { symbol: "GOOGL", marketCap: 3e12, industry: "Computer Software: Programming Data Processing" },
    { symbol: "GOOG", marketCap: 3e12, industry: "Computer Software: Programming Data Processing" },
    { symbol: "NEWSEMI", marketCap: 2e11, industry: "Semiconductors" },
    { symbol: "NOTMEMBER", marketCap: 9e12, industry: "Banks" },
    ...Array.from({ length: 30 }, (_, i) => ({ symbol: `T${i}`, marketCap: 1e11 - i * 1e9, industry: "Beverages" })),
  ];
  const top = rankTopByMarketCap(members, rows)!;
  assert.equal(top.length, 25);
  assert.deepEqual(top.slice(0, 4).map((t) => t.ticker), ["NVDA", "MSFT", "AAPL", "GOOGL"]);
  assert.ok(!top.some((t) => t.ticker === "GOOG" || t.ticker === "NOTMEMBER"));
  assert.equal(top.find((t) => t.ticker === "NEWSEMI")?.group, "semis");
  assert.equal(top.find((t) => t.ticker === "T0")?.group, "other");
  const groups = buildSectorGroups(top);
  assert.ok(groups.find((g) => g.id === "semis")!.members.includes("NEWSEMI"));
  assert.equal(groups.find((g) => g.id === "financials")!.etf, "XLF");
});

test("dynamic top 25 refuses a broken screener response", () => {
  assert.equal(rankTopByMarketCap(["NVDA", "MSFT"], [{ symbol: "NVDA", marketCap: 1, industry: null }]), null);
  assert.equal(classifyTicker("ASML", "Industrial Machinery/Components"), "semis");
  assert.equal(classifyTicker("ZZZZ", "Computer Software: Prepackaged Software"), "software");
});
