import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_ORDER_HISTORY_COLUMNS, contractMismatch, fillPnl, fillsForPosition, parseHistoryRow } from "./fills.js";

const row = (o: { id: string; side: string; qty: string; price: string; isOpen: boolean; pos: string; status?: string; at?: string }) =>
  parseHistoryRow(DEFAULT_ORDER_HISTORY_COLUMNS, [o.id, "206", "1", o.qty, o.side, "market", o.status ?? "Filled", o.qty, o.price, "0", "0", "IOC", null, "1767951991995", o.at ?? "1767951992000", String(o.isOpen), o.pos, null, null, null, null, ""]);

test("parses the docs' example row", () => {
  const o = parseHistoryRow(DEFAULT_ORDER_HISTORY_COLUMNS, ["7277816997907785466", "206", "1152263", "10.00", "sell", "market", "Filled", "10", "90263", "90300.67", "0", "IOC", null, "1767951991995", "1767951992000", "false", "7277816997846856994", null, null, null, null, ""]);
  assert.equal(o.positionId, "7277816997846856994");
  assert.equal(o.isOpen, false);
  assert.equal(o.avgPrice, 90263);
  assert.equal(o.filledQty, 10);
});

test("entry and exit from opening and closing fills (partial closes averaged)", () => {
  const h = [
    row({ id: "1", side: "buy", qty: "0.02", price: "3713.46", isOpen: true, pos: "P" }),
    row({ id: "2", side: "sell", qty: "0.01", price: "3701.00", isOpen: false, pos: "P" }),
    row({ id: "3", side: "sell", qty: "0.01", price: "3699.00", isOpen: false, pos: "P", at: "1767951999000" }),
    row({ id: "4", side: "sell", qty: "0.01", price: "3600", isOpen: false, pos: "OTHER" }),
    row({ id: "5", side: "sell", qty: "0.01", price: "3600", isOpen: false, pos: "P", status: "Cancelled" }),
  ];
  const f = fillsForPosition(h, "P")!;
  assert.equal(f.entry, 3713.46);
  assert.equal(f.exit, 3700);
  assert.equal(f.qty, 0.02);
  assert.equal(f.closedAt, 1767951999000);
});

test("no closing fill yet → null", () => {
  assert.equal(fillsForPosition([row({ id: "1", side: "buy", qty: "0.01", price: "1", isOpen: true, pos: "P" })], "P"), null);
});

test("P&L from fills: gold long, GBPJPY short", () => {
  assert.ok(Math.abs(fillPnl({ side: "buy", entry: 3713.46, exit: 3701.6, qty: 0.01, contractSize: 100, quoteToAccount: 1 }) - -11.86) < 1e-9);
  const jpy = fillPnl({ side: "sell", entry: 208.632, exit: 208.696, qty: 0.1, contractSize: 100_000, quoteToAccount: 1 / 155 });
  assert.ok(Math.abs(jpy - -4.129) < 0.01);
});

test("contract mismatch: 10x apart is flagged, close values aren't", () => {
  assert.equal(contractMismatch(-3.63, -32.96), true);
  assert.equal(contractMismatch(-11.86, -12.46), false);
  assert.equal(contractMismatch(-1, -2.5), false); // under $2 apart
  assert.equal(contractMismatch(-5, null), false);
});

test("closed positions from history: only ones with both sides", async () => {
  const { closedPositions } = await import("./fills.js");
  const h = [
    row({ id: "1", side: "sell", qty: "0.1", price: "208.632", isOpen: true, pos: "A" }),
    row({ id: "2", side: "buy", qty: "0.1", price: "208.702", isOpen: false, pos: "A" }),
    row({ id: "3", side: "buy", qty: "0.01", price: "26393", isOpen: true, pos: "B" }),
  ];
  const c = closedPositions(h);
  assert.equal(c.length, 1);
  assert.equal(c[0]!.positionId, "A");
  assert.equal(c[0]!.side, "sell");
  assert.equal(c[0]!.exit, 208.702);
});

test("a zero avgPrice is unknown, not a fill at 0", () => {
  const h = [
    row({ id: "1", side: "sell", qty: "0.1", price: "0", isOpen: true, pos: "S" }),
    row({ id: "2", side: "buy", qty: "0.1", price: "57.0", isOpen: false, pos: "S" }),
  ];
  assert.equal(fillsForPosition(h, "S"), null);
});

test("broker stop and target for a position, from its own open orders", async () => {
  const { brokerLevels, parseHistoryRow, DEFAULT_ORDER_HISTORY_COLUMNS: C } = await import("./fills.js");
  // id, instr, route, qty, side, type, status, filledQty, avgPrice, price, stopPrice, ..., positionId at 16
  const order = (id: string, type: string, price: string, stopPrice: string, pos: string) =>
    parseHistoryRow(C, [id, "1", "1", "0.01", "sell", type, "New", "0", "0", price, stopPrice, "GTC", null, "0", "0", "false", pos, null, null, null, null, ""]);
  const orders = [
    order("SL1", "stop", "0", "3671.54", "P1"),
    order("TP1", "limit", "3716.23", "0", "P1"),
    order("SL2", "stop", "0", "3669.36", "P2"),
    order("TP2", "limit", "3715.74", "0", "P2"),
  ];
  assert.deepEqual(brokerLevels({ id: "P1", raw: { stopLossId: "SL1", takeProfitId: "TP1" } }, orders), { stop: 3671.54, target: 3716.23 });
  // No ids on the row: found by the position's own orders.
  assert.deepEqual(brokerLevels({ id: "P2", raw: {} }, orders), { stop: 3669.36, target: 3715.74 });
  assert.deepEqual(brokerLevels({ id: "P3", raw: { stopLossId: "0" } }, orders), { stop: null, target: null });
});

test("chart levels use each position's broker stop, not the bot's last order", async () => {
  const { futuresOverlay } = await import("../chartData.js");
  const events = [{ kind: "order_placed", side: "buy", lots: 0.01, entryPrice: 3713.46, stopLoss: 3701.6, takeProfit: 3741.81, message: "x", createdAt: 1 }];
  const open = [
    { side: "long" as const, qty: 0.01, avgPrice: 3678.46, unrealizedPl: 1, stop: 3671.54, target: 3716.23 },
    { side: "long" as const, qty: 0.01, avgPrice: 3673.34, unrealizedPl: 2, stop: 3669.36, target: 3715.74 },
  ];
  const { levels } = futuresOverlay(events, open, []);
  const prices = levels.map((l) => l.price);
  assert.ok(!prices.includes(3701.6) && !prices.includes(3741.81));
  assert.ok(prices.includes(3671.54) && prices.includes(3669.36) && prices.includes(3716.23));
  // Broker levels unknown: an old order at a different entry isn't used either.
  const guess = futuresOverlay(events, [{ side: "long", qty: 0.01, avgPrice: 3678.46, unrealizedPl: 1 }], []);
  assert.equal(guess.levels.length, 1);
});
