import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CreditBudget,
  dailyToHourly,
  dxyFromPairs,
  parseCboeQuote,
  parseCoinbase,
  parseNasdaqQuote,
  parseTreasuryCsv,
  parseTwelve,
  scaleBars,
  type HBar,
} from "./marketDataParse.js";

const H = 3_600_000;

test("Twelve Data: UTC datetimes, newest-first → oldest-first, errors throw", () => {
  const bars = parseTwelve({
    meta: { symbol: "XAU/USD" },
    values: [
      { datetime: "2026-12-04 16:00:00", open: "2651.2", high: "2655", low: "2649", close: "2654.1" },
      { datetime: "2026-12-04 15:00:00", open: "2648", high: "2652", low: "2646", close: "2651.2" },
    ],
    status: "ok",
  });
  assert.equal(bars.length, 2);
  assert.equal(bars[0]!.t, Date.UTC(2026, 11, 4, 15));
  assert.equal(bars[1]!.c, 2654.1);
  assert.throws(() => parseTwelve({ code: 429, message: "You have run out of API credits", status: "error" }), /run out/);
});

test("Coinbase candles", () => {
  const bars = parseCoinbase([
    [1796600000 + 3600, 97000, 97500, 97100, 97400, 12.3],
    [1796600000, 96800, 97200, 96900, 97100, 10],
  ]);
  assert.equal(bars.length, 2);
  assert.equal(bars[0]!.t, 1796600000 * 1000);
  assert.deepEqual([bars[1]!.o, bars[1]!.h, bars[1]!.l, bars[1]!.c], [97100, 97500, 97000, 97400]);
  assert.throws(() => parseCoinbase({ message: "NotFound" }), /NotFound/);
});

test("Treasury CSV → 10-year yields, then hourly bars for the scorers", () => {
  const csv = `Date,"1 Mo","1.5 Month","2 Mo","3 Mo","4 Mo","6 Mo","1 Yr","2 Yr","3 Yr","5 Yr","7 Yr","10 Yr","20 Yr","30 Yr"
12/03/2026,4.29,4.30,4.35,4.34,4.45,4.52,4.71,4.86,4.89,4.92,4.99,5.08,5.47,5.42
12/02/2026,4.29,4.31,4.30,4.33,4.45,4.52,4.72,4.86,4.88,4.91,4.98,5.07,5.46,5.42`;
  const days = parseTreasuryCsv(csv);
  assert.deepEqual(days, [{ t: Date.UTC(2026, 11, 2), y10: 5.07 }, { t: Date.UTC(2026, 11, 3), y10: 5.08 }]);
  const hourly = dailyToHourly(days.map((d) => ({ t: d.t, v: d.y10 })), Date.UTC(2026, 11, 4, 2));
  assert.equal(hourly[0]!.t, Date.UTC(2026, 11, 2, 20));
  assert.equal(hourly[0]!.c, 5.07);
  assert.equal(hourly.find((b) => b.t === Date.UTC(2026, 11, 3, 19))!.c, 5.07);
  assert.equal(hourly.find((b) => b.t === Date.UTC(2026, 11, 3, 20))!.c, 5.08);
  assert.equal(hourly.at(-1)!.t, Date.UTC(2026, 11, 4, 2));
});

test("live levels from CBOE and Nasdaq", () => {
  assert.equal(parseCboeQuote({ data: { symbol: "_VIX", current_price: 16.42 } }), 16.42);
  assert.equal(parseCboeQuote({ data: { close: "21345.5" } }), 21345.5);
  assert.equal(parseCboeQuote({}), null);
  assert.equal(parseNasdaqQuote({ data: { primaryData: { lastSalePrice: "$21,345.67" } } }), 21345.67);
  assert.equal(parseNasdaqQuote({ data: null }), null);
});

test("ETF bars scaled to the index keep % moves exact", () => {
  const bars: HBar[] = [{ t: 0, o: 500, h: 505, l: 498, c: 502 }, { t: H, o: 502, h: 510, l: 501, c: 510 }];
  const s = scaleBars(bars, 20_910);
  assert.equal(s.at(-1)!.c, 20_910);
  assert.ok(Math.abs(s[1]!.c / s[0]!.c - 510 / 502) < 1e-12);
});

test("dollar index from its six pairs", () => {
  const bar = (c: number, t = 0): HBar => ({ t, o: c, h: c, l: c, c });
  // Roughly late-2024 rates → DXY near 106.
  const dxy = dxyFromPairs({
    EURUSD: [bar(1.05)], USDJPY: [bar(150)], GBPUSD: [bar(1.27)], USDCAD: [bar(1.4)], USDSEK: [bar(10.9)], USDCHF: [bar(0.88)],
  });
  assert.equal(dxy.length, 1);
  assert.ok(dxy[0]!.c > 104 && dxy[0]!.c < 109, String(dxy[0]!.c));
  // A missing pair at that hour → no bar.
  assert.equal(dxyFromPairs({ EURUSD: [bar(1.05)], USDJPY: [], GBPUSD: [bar(1.27)], USDCAD: [bar(1.4)], USDSEK: [bar(10.9)], USDCHF: [bar(0.88)] }).length, 0);
});

test("credit budget: 8 a minute, daily cap", () => {
  const b = new CreditBudget(8, 10);
  const t0 = 1_000_000_000_000;
  for (let i = 0; i < 8; i++) {
    assert.equal(b.waitFor(1, t0), 0);
    b.spend(1, t0);
  }
  assert.ok(b.waitFor(1, t0 + 1000) > 55_000);
  assert.equal(b.waitFor(1, t0 + 61_000), 0);
  b.spend(2, t0 + 61_000);
  assert.equal(b.waitFor(1, t0 + 62_000), -1);
  assert.equal(b.usedToday, 10);
});

import { parseCboeVixHistory } from "./marketDataParse.js";

test("CBOE VIX history CSV", () => {
  const rows = parseCboeVixHistory("DATE,OPEN,HIGH,LOW,CLOSE\n12/03/2026,15.1,16.0,14.9,15.5\n12/04/2026,15.5,17.2,15.2,16.8\nbad,line\n");
  assert.deepEqual(rows, [
    { t: Date.UTC(2026, 11, 3), v: 15.5 },
    { t: Date.UTC(2026, 11, 4), v: 16.8 },
  ]);
});
