import { test } from "node:test";
import assert from "node:assert/strict";
import { findAgentic, maskAccount, parseOptionPositions, parsePortfolio, pickTool } from "./agenticParse.js";
import { argsFor, SYNONYMS, type ToolSchema } from "./mcpArgs.js";

test("finds the Agentic account among Robinhood's accounts", () => {
  const data = { accounts: [{ account_number: "5RB11111", type: "individual", nickname: "Main" }, { account_number: "AG994417", brokerage_account_type: "agentic", nickname: "Agent" }] };
  assert.deepEqual(findAgentic(data), { number: "AG994417", label: "Agent" });
  assert.deepEqual(findAgentic([{ accountNumber: "X1", is_agentic: true }]), { number: "X1", label: null });
  assert.equal(findAgentic({ accounts: [{ account_number: "5RB11111", type: "individual" }] }), null, "no agentic account: never falls back to the main account");
  assert.equal(maskAccount("AG994417"), "••••4417");
  // Robinhood's real shape: agentic_allowed marks the account agents may trade.
  assert.deepEqual(findAgentic({ results: [{ account_number: "5RB1", agentic_allowed: false, type: "cash" }, { account_number: "9AG2", agentic_allowed: true, type: "cash" }] }), { number: "9AG2", label: "cash" });
  assert.equal(findAgentic({ results: [{ account_number: "5RB1", agentic_allowed: false, nickname: "agent stuff" }] }), null, "read-only accounts are never picked");
});

test("portfolio: value, buying power and cash by name, wherever they sit", () => {
  assert.deepEqual(parsePortfolio({ portfolio: { equity: "512.40", buying_power: { amount: "300.10" }, cash: 300.1 } }), { equity: 512.4, buyingPower: 300.1, cash: 300.1 });
  assert.deepEqual(parsePortfolio({}), { equity: null, buyingPower: null, cash: null });
});

test("option positions: per-share average, P&L ×100 × contracts, empty rows skipped", () => {
  const rows = parseOptionPositions({ results: [
    { chain_symbol: "SPY", option_type: "call", strike_price: "600", expiration_date: "2026-12-19T00:00:00Z", quantity: "2", average_price: "150.00", mark_price: "1.80" },
    { chain_symbol: "QQQ", type: "put", strike: 500, expiration: "2026-12-18", quantity: 1, average_price: 2.1, mark: 1.6 },
    { chain_symbol: "IWM", quantity: "0", average_price: 1, mark: 1 },
  ] });
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], { symbol: "SPY", type: "call", strike: 600, expiration: "2026-12-19", quantity: 2, avgPrice: 1.5, mark: 1.8, pnl: 60 });
  assert.equal(rows[1]!.pnl, -50);
});

test("pickTool prefers the exact name, then patterns in order", () => {
  assert.equal(pickTool(["get_option_positions", "get_positions"], [/^get_option_positions$/, /option.*position/]), "get_option_positions");
  assert.equal(pickTool(["list_accounts"], [/^get_accounts$/, /accounts?$/i]), "list_accounts");
  assert.equal(pickTool(["get_quote"], [/portfolio/]), null);
});

test("calls that take an account get the Agentic account filled in", () => {
  const schema: ToolSchema = { name: "get_portfolio", description: "", inputSchema: { properties: { account_number: { type: "string" } }, required: ["account_number"] } };
  assert.deepEqual(argsFor(schema, { accountNumber: "AG994417" }, SYNONYMS), { account_number: "AG994417" });
  const noAcct: ToolSchema = { name: "get_equity_quotes", description: "", inputSchema: { properties: { symbols: { type: "array" } } } };
  assert.deepEqual(argsFor(noAcct, { accountNumber: "AG994417", symbol: "SPY" }, SYNONYMS), { symbols: ["SPY"] }, "tools without an account argument aren't given one");
});
