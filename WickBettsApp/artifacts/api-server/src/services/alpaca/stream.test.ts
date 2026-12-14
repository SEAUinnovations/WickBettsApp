import { test } from "node:test";
import assert from "node:assert/strict";
import { explainStreamError, parseStreamFrame, toAlpacaSymbol } from "./stream.js";

test("symbols map to Alpaca: stocks as-is, crypto with a slash, futures/FX/indices not on Alpaca", () => {
  assert.deepEqual(toAlpacaSymbol("aapl"), { kind: "stocks", symbol: "AAPL" });
  assert.deepEqual(toAlpacaSymbol("BRK.B"), { kind: "stocks", symbol: "BRK.B" });
  assert.deepEqual(toAlpacaSymbol("BTC-USD"), { kind: "crypto", symbol: "BTC/USD" });
  assert.deepEqual(toAlpacaSymbol("ETHUSD"), { kind: "crypto", symbol: "ETH/USD" });
  assert.deepEqual(toAlpacaSymbol("SOL/USDT"), { kind: "crypto", symbol: "SOL/USDT" });
  assert.equal(toAlpacaSymbol("ES=F"), null);
  assert.equal(toAlpacaSymbol("EURUSD=X"), null);
  assert.equal(toAlpacaSymbol("^GSPC"), null);
  assert.equal(toAlpacaSymbol("XAUUSD"), null, "gold isn't on Alpaca");
  assert.equal(toAlpacaSymbol("EURUSD"), null);
  assert.equal(toAlpacaSymbol("NAS100"), null);
  assert.equal(toAlpacaSymbol(""), null);
});

test("frames: trades, quotes, auth and errors", () => {
  const msgs = parseStreamFrame(
    JSON.stringify([
      { T: "success", msg: "authenticated" },
      { T: "t", S: "AAPL", p: 190.12, t: "2026-12-14T15:00:00Z" },
      { T: "q", S: "BTC/USD", bp: 100000, ap: 100010, t: "2026-12-14T15:00:01Z" },
      { T: "error", code: 409, msg: "insufficient subscription" },
      { T: "subscription", trades: ["AAPL"] },
    ]),
  );
  assert.equal(msgs[0]!.type, "authenticated");
  assert.deepEqual(msgs[1], { type: "trade", symbol: "AAPL", price: 190.12, at: Date.parse("2026-12-14T15:00:00Z") });
  assert.equal(msgs[2]!.type, "quote");
  assert.deepEqual(msgs[3], { type: "error", code: 409, message: "insufficient subscription" });
  assert.equal(msgs[4]!.type, "other");
  assert.deepEqual(parseStreamFrame("not json"), []);
  assert.deepEqual(parseStreamFrame("{}"), []);
});

test("errors in plain English", () => {
  assert.match(explainStreamError(409, "insufficient subscription", "sip"), /paid market data plan/);
  assert.match(explainStreamError(402, "auth failed", "iex"), /rejected the keys/);
  assert.match(explainStreamError(406, "connection limit exceeded", "iex"), /one stream per key/);
});
