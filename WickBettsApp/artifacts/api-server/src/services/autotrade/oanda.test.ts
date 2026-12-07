import { test } from "node:test";
import assert from "node:assert/strict";
import { isBackup, parseCandles, tagBackup, OANDA_INSTRUMENT, oandaBars } from "./oanda.js";

test("parses mid candles", () => {
  const bars = parseCandles({
    candles: [
      { complete: true, time: "2026-12-07T15:00:00.000000000Z", mid: { o: "21000.5", h: "21010", l: "20990", c: "21005" } },
      { complete: false, time: "bad", mid: {} },
    ],
  });
  assert.deepEqual(bars, [{ t: Date.parse("2026-12-07T15:00:00Z"), o: 21000.5, h: 21010, l: 20990, c: 21005 }]);
});

test("backup tag marks only the tagged array", () => {
  const a = tagBackup([{ t: 1, o: 1, h: 1, l: 1, c: 1 }]);
  assert.equal(isBackup(a), true);
  assert.equal(isBackup([...a]), false);
  assert.deepEqual(Object.keys(a), ["0"]);
});

test("maps our symbols and skips unknown ones", async () => {
  assert.equal(OANDA_INSTRUMENT.NAS100, "NAS100_USD");
  assert.equal(OANDA_INSTRUMENT.SOLUSD, undefined);
  delete process.env.OANDA_API_TOKEN;
  assert.equal(await oandaBars("NAS100", "5m", 0, 1), null);
});
