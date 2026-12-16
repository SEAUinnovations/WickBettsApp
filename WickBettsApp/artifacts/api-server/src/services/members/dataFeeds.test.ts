import { test } from "node:test";
import assert from "node:assert/strict";
import { FeedError, marketOf, parse, PROVIDERS, providerSymbol } from "./dataFeeds.js";

test("member (Yahoo-format) symbols map to each provider's spelling", () => {
  assert.equal(marketOf("AAPL"), "stock");
  assert.equal(marketOf("BTC-USD"), "crypto");
  assert.equal(marketOf("EURUSD=X"), "fx");
  assert.equal(marketOf("ES=F"), "futures");
  assert.equal(marketOf("^GSPC"), "index");
  assert.equal(providerSymbol("twelvedata", "BTC-USD"), "BTC/USD");
  assert.equal(providerSymbol("twelvedata", "EURUSD=X"), "EUR/USD");
  assert.equal(providerSymbol("twelvedata", "^GSPC"), "SPX");
  assert.equal(providerSymbol("massive", "AAPL"), "AAPL");
  assert.equal(providerSymbol("massive", "ETH-USD"), "X:ETHUSD");
  assert.equal(providerSymbol("massive", "GBPUSD=X"), "C:GBPUSD");
  assert.equal(providerSymbol("alpaca", "SOL-USD"), "SOL/USD");
  assert.equal(providerSymbol("databento", "ES=F"), "ES.v.0");
  assert.equal(providerSymbol("databento", "MNQ=F"), "MNQ.v.0");
});

test("a market the provider doesn't carry says so (and the bot falls back)", () => {
  assert.throws(() => providerSymbol("twelvedata", "ES=F"), (e: unknown) => e instanceof FeedError && e.kind === "coverage" && /futures/.test(e.message));
  assert.throws(() => providerSymbol("alpaca", "EURUSD=X"), /forex/);
  assert.throws(() => providerSymbol("databento", "AAPL"), /stock/);
});

test("every provider has sign-up, pricing, key and docs links", () => {
  for (const p of Object.values(PROVIDERS)) {
    for (const u of [p.signupUrl, p.pricingUrl, p.keyUrl, p.docsUrl]) assert.match(u, /^https:\/\//, `${p.key} ${u}`);
    assert.ok(p.covers.length > 0);
  }
  assert.ok(PROVIDERS.alpaca.fields.secret, "Alpaca needs a secret too");
});

test("replies parse into bars, oldest first", () => {
  const td = parse.twelvedata({ status: "ok", values: [{ datetime: "2026-12-16 14:00:00", open: "1", high: "2", low: "0.5", close: "1.5", volume: "10" }, { datetime: "2026-12-16 13:00:00", open: "1", high: "2", low: "0.5", close: "1.2", volume: "9" }] });
  assert.deepEqual(td.map((b) => b.t), [Date.UTC(2026, 11, 16, 13), Date.UTC(2026, 11, 16, 14)]);
  assert.equal(parse.twelvedata({ values: [{ datetime: "2026-12-16", open: 1, high: 1, low: 1, close: 1 }] })[0]!.t, Date.UTC(2026, 11, 16));
  assert.throws(() => parse.twelvedata({ status: "error", message: "**apikey** parameter is incorrect" }), (e: unknown) => e instanceof FeedError && e.kind === "auth");
  assert.equal(parse.massive({ status: "OK", results: [{ t: 1, o: 1, h: 2, l: 0, c: 1, v: 5 }] }).length, 1);
  assert.throws(() => parse.massive({ status: "NOT_AUTHORIZED", message: "bad key" }), (e: unknown) => e instanceof FeedError && e.kind === "auth");
  assert.equal(parse.alpaca([{ t: "2026-12-16T14:00:00Z", o: 1, h: 2, l: 0, c: 1, v: 3 }])[0]!.t, Date.UTC(2026, 11, 16, 14));
  const db = parse.databento('{"hd":{"ts_event":"2026-12-16T14:00:00.000000000Z"},"open":"6050.25","high":"6060.00","low":"6045.00","close":"6055.50","volume":1200}\n\n{bad');
  assert.equal(db.length, 1);
  assert.equal(db[0]!.c, 6055.5);
});
