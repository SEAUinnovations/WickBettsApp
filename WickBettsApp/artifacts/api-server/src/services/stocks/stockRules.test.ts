import { test } from "node:test";
import assert from "node:assert/strict";
import { defaultTickers, limitFor, liveGate, nextStop, settingsOf, sharesFor, stopFor, usRegularHours } from "./stockRules.js";
import { parseBars, parseOrderId, parsePortfolio, parsePositions, parseQuotes } from "./robinhoodData.js";
import { argsFor, parseToolResult, SYNONYMS, type ToolSchema } from "../robinhood/mcpTools.js";

test("settings: safe defaults, clamped, tickers default to ETFs + watchlist", () => {
  const s = settingsOf({});
  assert.equal(s.enabled, false);
  assert.equal(s.mode, "paper");
  assert.equal(s.approval, "propose");
  assert.equal(s.stopPct, 20);
  assert.equal(s.breakEvenPct, 20);
  assert.ok(s.tickers.includes("SPY") && s.tickers.includes("NVDA"));
  assert.ok(!s.tickers.includes("SOXL"));
  assert.equal(settingsOf({ stopPct: 99, riskPct: -1 }).stopPct, 50);
  assert.equal(settingsOf({ riskPct: -1 }).riskPct, 0.1);
  assert.deepEqual(settingsOf({ tickers: ["aapl", "bad ticker", "AAPL"] }).tickers, ["AAPL"]);
  assert.ok(defaultTickers().length > 10);
});

test("stop and break-even", () => {
  assert.equal(stopFor(100, 20), 80);
  assert.equal(nextStop({ entryPrice: 100, stopPrice: 80 }, 110, 20), 80);
  assert.equal(nextStop({ entryPrice: 100, stopPrice: 80 }, 120, 20), 100);
  assert.equal(nextStop({ entryPrice: 100, stopPrice: 100 }, 90, 20), 100, "never lowered");
});

test("sizing: risk, position cap and buying power; whole or fractional", () => {
  // $1,000 account, 2% risk = $20; 20% stop on $50 = $10/share → 2 shares; cap 20% = $200 → 4 shares.
  assert.equal(sharesFor({ equity: 1000, buyingPower: 1000, price: 50, stopPct: 20, riskPct: 2, maxPositionPct: 20, fractional: false }), 2);
  // Cap binds: 10% risk → 10 shares by risk, cap 20% → 4.
  assert.equal(sharesFor({ equity: 1000, buyingPower: 1000, price: 50, stopPct: 20, riskPct: 10, maxPositionPct: 20, fractional: false }), 4);
  // Cash binds.
  assert.equal(sharesFor({ equity: 1000, buyingPower: 60, price: 50, stopPct: 20, riskPct: 10, maxPositionPct: 20, fractional: false }), 1);
  // Pricey stock: whole shares → 0, fractional → some.
  assert.equal(sharesFor({ equity: 1000, buyingPower: 1000, price: 900, stopPct: 20, riskPct: 2, maxPositionPct: 20, fractional: false }), 0);
  assert.equal(sharesFor({ equity: 1000, buyingPower: 1000, price: 900, stopPct: 20, riskPct: 2, maxPositionPct: 20, fractional: true }), 0.1111);
});

test("live gate needs a proven paper record", () => {
  const now = Date.parse("2026-12-20T00:00:00Z");
  const old = new Date(now - 10 * 86_400_000);
  const good = Array.from({ length: 20 }, (_, i) => ({ pnl: i % 2 ? 30 : -10, openedAt: old }));
  assert.equal(liveGate(good, now).ready, true);
  assert.equal(liveGate(good.slice(0, 5), now).ready, false);
  assert.equal(liveGate(good.map((g) => ({ ...g, pnl: -5 })), now).ready, false);
});

test("hours and limits", () => {
  assert.equal(usRegularHours(1, 9 * 60 + 30), true);
  assert.equal(usRegularHours(1, 16 * 60), false);
  assert.equal(usRegularHours(6, 12 * 60), false);
  assert.equal(limitFor("buy", { last: 100, bid: 99.9, ask: 100 }), 100.2);
  assert.equal(limitFor("sell", { last: 100, bid: 99.9, ask: 100 }), 99.7);
});

test("Robinhood outputs: bars, quotes, portfolio, positions, order id", () => {
  const bars = parseBars({ results: [{ historicals: [{ begins_at: "2026-12-01T15:00:00Z", open_price: "10", high_price: "11", low_price: "9", close_price: "10.5" }, { begins_at: "2026-12-01T14:00:00Z", open_price: "9", close_price: "10" }] }] });
  assert.equal(bars.length, 2);
  assert.equal(bars[0]!.c, 10, "sorted oldest first");
  assert.equal(bars[1]!.h, 11);
  const q = parseQuotes([{ symbol: "aapl", last_trade_price: "190.5", bid_price: "190.4", ask_price: "190.6" }]);
  assert.equal(q.get("AAPL")?.last, 190.5);
  assert.deepEqual(parsePortfolio({ account: { buying_power: "500.25" }, total_value: 1200 }), { buyingPower: 500.25, totalValue: 1200 });
  assert.deepEqual(parsePositions({ positions: [{ symbol: "SPY", quantity: "2", average_buy_price: "600" }, { symbol: "X", quantity: 0 }] }), [{ symbol: "SPY", qty: 2, avgPrice: 600 }]);
  assert.equal(parseOrderId({ order: { id: "abc" } }), "abc");
});

test("MCP: arguments mapped onto the tool's own names; missing required fields refuse", () => {
  const schema: ToolSchema = {
    name: "place_equity_order",
    description: "",
    inputSchema: { properties: { ticker: { type: "string" }, order_side: { type: "string", enum: ["BUY", "SELL"] }, qty: { type: "number" }, limit_price: { type: "number" }, account_number: { type: "string" } }, required: ["ticker", "order_side", "qty"] },
  };
  assert.deepEqual(argsFor(schema, { symbol: "AAPL", side: "buy", quantity: "2", limitPrice: 190.2 }, SYNONYMS), { ticker: "AAPL", order_side: "BUY", qty: 2, limit_price: 190.2 });
  assert.throws(() => argsFor(schema, { symbol: "AAPL" }, SYNONYMS), /needs order_side, qty/);
  const arr: ToolSchema = { name: "get_equity_quotes", description: "", inputSchema: { properties: { symbols: { type: "array" } } } };
  assert.deepEqual(argsFor(arr, { symbol: "AAPL" }, SYNONYMS), { symbols: ["AAPL"] });
  assert.deepEqual(parseToolResult({ content: [{ type: "text", text: '{"a":1}' }] }), { a: 1 });
  assert.throws(() => parseToolResult({ isError: true, content: [{ type: "text", text: "market closed" }] }), /market closed/);
});
