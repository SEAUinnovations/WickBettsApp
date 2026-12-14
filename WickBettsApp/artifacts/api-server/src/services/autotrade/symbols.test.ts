import { test } from "node:test";
import assert from "node:assert/strict";
import { canonicalSymbol, matchBrokerName, quoteToAccountRate, trades247 } from "./symbols.js";

test("canonical symbols from broker aliases", () => {
  assert.equal(canonicalSymbol("US500"), "SPX500");
  assert.equal(canonicalSymbol("ustec"), "NAS100");
  assert.equal(canonicalSymbol("DJ30"), "US30");
  assert.equal(canonicalSymbol("gold"), "XAUUSD");
  assert.equal(canonicalSymbol("EURUSD"), "EURUSD");
  assert.equal(canonicalSymbol("EURGBP"), null);
});

test("matches the broker's instrument name, including suffixed names", () => {
  const names = ["EURUSD", "US500.cash", "XAUUSD.r", "USTEC", "GBPJPY", "XAGUSD"];
  assert.equal(matchBrokerName("SPX500", names), "US500.cash");
  assert.equal(matchBrokerName("XAUUSD", names), "XAUUSD.r");
  assert.equal(matchBrokerName("NAS100", names), "USTEC");
  assert.equal(matchBrokerName("US30", names), null);
});

test("converts JPY P&L to USD via USDJPY", () => {
  const mids: Record<string, number> = { USDJPY: 150 };
  const rate = quoteToAccountRate("JPY", "USD", (p) => mids[p] ?? null);
  assert.ok(rate && Math.abs(rate - 1 / 150) < 1e-12);
  assert.equal(quoteToAccountRate("USD", "USD", () => null), 1);
  assert.equal(quoteToAccountRate("JPY", "EUR", () => null), null);
});

test("crypto CFDs: aliases, 24/7, broker matching", () => {
  assert.equal(canonicalSymbol("BTCUSD"), "BTCUSD");
  assert.equal(canonicalSymbol("bitcoin"), "BTCUSD");
  assert.equal(canonicalSymbol("ETH/USD"), "ETHUSD");
  assert.equal(matchBrokerName("SOLUSD", ["SOLUSD.x", "XAUUSD"]), "SOLUSD.x");
  assert.equal(trades247("BTCUSD"), true);
  assert.equal(trades247("NAS100"), false);
});
