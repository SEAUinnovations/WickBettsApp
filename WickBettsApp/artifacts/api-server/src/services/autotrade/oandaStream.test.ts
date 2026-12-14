import { test } from "node:test";
import assert from "node:assert/strict";
import { parseLatestCandle, parseStreamLine } from "./oandaStream.js";
import { withLiveBar } from "../chartData.js";

test("OANDA stream lines: prices become mids for our symbols; heartbeats and others are skipped", () => {
  const p = parseStreamLine('{"type":"PRICE","instrument":"NAS100_USD","time":"2026-12-08T14:30:00.000000000Z","bids":[{"price":"26000.0","liquidity":1}],"asks":[{"price":"26002.0","liquidity":1}]}');
  assert.deepEqual(p, { symbol: "NAS100", price: 26001, at: Date.parse("2026-12-08T14:30:00.000Z") });
  assert.equal(parseStreamLine('{"type":"HEARTBEAT","time":"2026-12-08T14:30:05Z"}'), null);
  assert.equal(parseStreamLine('{"type":"PRICE","instrument":"EUR_GBP","bids":[{"price":"0.85"}],"asks":[{"price":"0.85"}]}'), null);
  assert.equal(parseStreamLine("not json"), null);
});

test("live candle: updates the forming bar or starts the next one", () => {
  const bars = [{ t: 0, o: 10, h: 11, l: 9, c: 10 }];
  const same = withLiveBar(bars, 60_000, 12, 30_000);
  assert.deepEqual(same[0], { t: 0, o: 10, h: 12, l: 9, c: 12 });
  const next = withLiveBar(bars, 60_000, 8, 90_000);
  assert.equal(next.length, 2);
  assert.deepEqual(next[1], { t: 60_000, o: 10, h: 10, l: 8, c: 8 });
  assert.equal(bars.length, 1, "input untouched");
});

test("polled 5-second candles give the latest mid", () => {
  const p = parseLatestCandle({ candles: [{ time: "2026-12-08T15:00:00Z", mid: { c: "3780.1" } }, { time: "2026-12-08T15:00:05Z", mid: { c: "3780.6" } }] });
  assert.deepEqual(p, { price: 3780.6, at: Date.parse("2026-12-08T15:00:05Z") });
  assert.equal(parseLatestCandle({ candles: [] }), null);
});
