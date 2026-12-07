import { test } from "node:test";
import assert from "node:assert/strict";
import {
  aggregateBars,
  chartTf,
  cryptoOverlay,
  fmt,
  futuresOverlay,
  geckoTimeframe,
  parseGeckoOhlcv,
  poolFromLookup,
  priceAt,
  smaOverlays,
} from "./chartData.js";

const H = 3_600_000;

test("aggregateBars buckets hourly bars into 4H", () => {
  const bars = Array.from({ length: 8 }, (_, i) => ({ t: i * H, o: i, h: i + 1, l: i - 1, c: i + 0.5, v: 10 }));
  const out = aggregateBars(bars, 4 * H);
  assert.equal(out.length, 2);
  assert.deepEqual(out[0], { t: 0, o: 0, h: 4, l: -1, c: 3.5, v: 40 });
  assert.equal(out[1]!.o, 4);
  assert.equal(out[1]!.c, 7.5);
});

test("parseGeckoOhlcv converts seconds, sorts ascending and drops junk", () => {
  const json = { data: { attributes: { ohlcv_list: [[1700000600, 2, 3, 1, 2.5, 100], [1700000000, 1, 2, 0.5, 1.5, 50], ["x"], [0, 1, 1, 1, 1, 1]] } } };
  const bars = parseGeckoOhlcv(json);
  assert.equal(bars.length, 2);
  assert.equal(bars[0]!.t, 1700000000_000);
  assert.equal(bars[1]!.c, 2.5);
  assert.equal(bars[1]!.v, 100);
  assert.deepEqual(parseGeckoOhlcv({}), []);
});

test("geckoTimeframe and chartTf", () => {
  assert.deepEqual(geckoTimeframe("15m"), { timeframe: "minute", aggregate: 15 });
  assert.deepEqual(geckoTimeframe("4H"), { timeframe: "hour", aggregate: 4 });
  assert.equal(chartTf("1D"), "1D");
  assert.equal(chartTf("7m"), "15m");
});

test("poolFromLookup reads GeckoTerminal and DexScreener shapes", () => {
  assert.equal(poolFromLookup({ data: [{ id: "solana_POOL1", attributes: { address: "POOL1" } }] }), "POOL1");
  assert.equal(poolFromLookup({ data: [{ id: "solana_POOL2", attributes: {} }] }), "POOL2");
  assert.equal(poolFromLookup({ pairs: [{ pairAddress: "small", liquidity: { usd: 5 } }, { pairAddress: "big", liquidity: { usd: 500 } }] }), "big");
  assert.equal(poolFromLookup({ pairs: [] }), null);
});

test("smaOverlays aligns with bars", () => {
  const bars = Array.from({ length: 120 }, (_, i) => ({ t: i, o: i, h: i, l: i, c: i }));
  const o = smaOverlays(bars);
  assert.equal(o["20"].length, 120);
  assert.equal(o["20"][18], null);
  assert.equal(o["20"][19], 9.5);
  assert.equal(o["100"][99], 49.5);
});

test("priceAt uses the bar containing t", () => {
  const bars = [{ t: 0, o: 1, h: 1, l: 1, c: 1 }, { t: 10, o: 2, h: 2, l: 2, c: 2 }];
  assert.equal(priceAt(bars, 15), 2);
  assert.equal(priceAt(bars, 5), 1);
  assert.equal(priceAt([], 5), null);
});

test("futuresOverlay: entries from orders, SL/TP from the latest order on the open side", () => {
  const events = [
    { kind: "order_placed", side: "buy", lots: 0.1, entryPrice: 2000, stopLoss: 1990, takeProfit: 2020, message: "", createdAt: 1 },
    { kind: "risk_block", side: "buy", lots: null, entryPrice: null, stopLoss: null, takeProfit: null, message: "", createdAt: 2 },
    { kind: "order_placed", side: "buy", lots: 0.2, entryPrice: 2005, stopLoss: 1995, takeProfit: 2030, message: "", createdAt: 3 },
  ];
  const r = futuresOverlay(events, [{ side: "long", qty: 0.2, avgPrice: 2005, unrealizedPl: 5 }], []);
  assert.equal(r.markers.length, 2);
  assert.equal(r.markers[1]!.label, "Buy 0.2 lots @ 2005.00");
  assert.deepEqual(r.levels.map((l) => [l.kind, l.price]), [["entry", 2005], ["stop", 1995], ["target", 2030]]);
});

test("cryptoOverlay: open position shows stop and both targets; after TP1 shows the trail", () => {
  const rule = { tp1Pct: 50, tp1SellPct: 50, tp2Pct: 120, stopPct: 25, trailPct: 30 };
  const pos = { status: "open", entryPriceSol: 1e-6, highPriceSol: 2e-6, lastPriceSol: 1.5e-6, tp1Done: false, openedAt: 0, closedAt: null, exitReason: null };
  const a = cryptoOverlay(pos, rule, [], []);
  assert.deepEqual(a.levels.map((l) => l.kind), ["entry", "stop", "target", "target"]);
  assert.ok(Math.abs(a.levels[1]!.price - 0.75e-6) < 1e-15);
  const b = cryptoOverlay({ ...pos, tp1Done: true }, rule, [{ createdAt: 5, message: "Sold 50% of X; P&L", priceSol: 1.6e-6 }], []);
  assert.deepEqual(b.levels.map((l) => l.kind), ["entry", "stop", "target", "trail"]);
  assert.equal(b.markers[1]!.kind, "partial");
  assert.equal(b.markers[1]!.label, "Sold 50% of X");
  const c = cryptoOverlay({ ...pos, status: "closed" }, rule, [{ createdAt: 5, message: "Sold X", priceSol: null }], [{ t: 0, o: 1, h: 1, l: 1, c: 3 }]);
  assert.equal(c.markers[1]!.kind, "exit");
  assert.equal(c.markers[1]!.price, 3);
  assert.equal(c.levels.length, 1);
});

test("fmt keeps small prices readable", () => {
  assert.equal(fmt(2345.678), "2345.68");
  assert.equal(fmt(0.000001234), "0.000001234");
});
