import { test } from "node:test";
import assert from "node:assert/strict";
import type { HistoryOrder } from "./fills.js";
import { parseHistoryRow, DEFAULT_ORDER_HISTORY_COLUMNS } from "./fills.js";
import { handModeFromEnv, handTradeAction, matchBotOrder, positionOwner } from "./ownership.js";

const order = (o: Partial<HistoryOrder>): HistoryOrder => ({
  id: "o1",
  positionId: "p1",
  tradableInstrumentId: 1,
  side: "buy",
  status: "Filled",
  filledQty: 0.1,
  avgPrice: 100,
  isOpen: true,
  lastModified: 0,
  ...o,
});

test("owner: the bot's recorded order id makes it a bot trade", () => {
  assert.equal(positionOwner("p1", [order({ id: "777" })], new Set(["777"])).owner, "bot");
});

test("owner: the wick- strategy tag makes it a bot trade (own lanes and copies), even without a record", () => {
  assert.equal(positionOwner("p1", [order({ strategyId: "wick-1a2b3c4d" })], new Set()).owner, "bot");
  assert.equal(positionOwner("p1", [order({ strategyId: "wick-copy-abc123" })], new Set()).owner, "bot");
});

test("owner: an opening order with no bot id and no tag is a hand trade", () => {
  assert.equal(positionOwner("p1", [order({ id: "9", strategyId: null })], new Set(["777"])).owner, "hand");
});

test("owner: closing orders and other positions don't count; nothing found is unknown", () => {
  const orders = [order({ isOpen: false, strategyId: "wick-x" }), order({ positionId: "p2", strategyId: "wick-x" })];
  assert.equal(positionOwner("p1", orders, new Set()).owner, "unknown");
});

test("history rows carry the strategy tag", () => {
  const cols = DEFAULT_ORDER_HISTORY_COLUMNS;
  const row = cols.map((c) => (c === "strategyId" ? "wick-abc" : c === "isOpen" ? "true" : c === "positionId" ? "p1" : c === "id" ? "5" : null));
  assert.equal(parseHistoryRow(cols, row).strategyId, "wick-abc");
});

const now = Date.parse("2026-12-14T15:00:00Z");
const ev = (e: Record<string, unknown>) => ({ brokerOrderId: null, symbol: "NAS100", side: "buy", entryPrice: 21000, stopLoss: 20950, createdAt: new Date(now - 60_000), ...e }) as any;

test("match: by broker order id first", () => {
  const a = ev({ brokerOrderId: "A", entryPrice: 1 });
  assert.equal(matchBotOrder({ avgPrice: 21000, side: "buy", symbol: "NAS100" }, [ev({}), a], { openingOrderIds: ["A"], nowMs: now }), a);
});

test("match: no price match on another symbol, the other side, an old order, or one already claimed", () => {
  const p = { avgPrice: 21010, side: "buy", symbol: "NAS100" };
  assert.equal(matchBotOrder(p, [ev({ symbol: "US30" })], { nowMs: now }), null);
  assert.equal(matchBotOrder(p, [ev({ side: "sell" })], { nowMs: now }), null);
  assert.equal(matchBotOrder(p, [ev({ createdAt: new Date(now - 3 * 3_600_000) })], { nowMs: now }), null);
  assert.equal(matchBotOrder(p, [ev({ brokerOrderId: "X" })], { nowMs: now, claimed: new Set(["X"]) }), null);
  assert.ok(matchBotOrder(p, [ev({})], { nowMs: now }));
});

test("hand trade: a broker stop the owner set is never touched", () => {
  const a = handTradeAction({ mode: "guard", hasStop: true, firstSeenMs: 0, nowMs: 10 * 60_000, side: "buy", price: 100, stopPct: 1, alreadyAlerted: false, alreadyTried: false });
  assert.deepEqual(a, { kind: "none" });
});

test("hand trade: unknown stop status waits for the broker check", () => {
  const a = handTradeAction({ mode: "guard", hasStop: null, firstSeenMs: 0, nowMs: 10 * 60_000, side: "buy", price: 100, stopPct: 1, alreadyAlerted: false, alreadyTried: false });
  assert.equal(a.kind, "wait");
});

test("hand trade: no stop inside the grace period → alert once, never a stop", () => {
  const base = { mode: "guard" as const, hasStop: false, firstSeenMs: now, nowMs: now + 30_000, side: "buy" as const, price: 100, stopPct: 1, alreadyTried: false };
  assert.equal(handTradeAction({ ...base, alreadyAlerted: false }).kind, "alert");
  assert.equal(handTradeAction({ ...base, alreadyAlerted: true }).kind, "wait");
});

test("hand trade: after the grace, a safety stop from the CURRENT price, on the safe side", () => {
  const base = { mode: "guard" as const, hasStop: false, firstSeenMs: now, nowMs: now + 121_000, stopPct: 1, alreadyAlerted: true, alreadyTried: false };
  // Long that already fell 3% below its entry of 100: the stop sits under today's 97, not at 99 (which would fill or be refused).
  const long = handTradeAction({ ...base, side: "buy", price: 97 });
  assert.equal(long.kind, "set_stop");
  assert.ok(long.kind === "set_stop" && long.stop < 97 && Math.abs(long.stop - 96.03) < 1e-9);
  const short = handTradeAction({ ...base, side: "sell", price: 103 });
  assert.ok(short.kind === "set_stop" && short.stop > 103);
});

test("hand trade: one attempt only, and alert / off modes never set a stop", () => {
  const base = { hasStop: false, firstSeenMs: now, nowMs: now + 600_000, side: "buy" as const, price: 100, stopPct: 1, alreadyAlerted: true };
  assert.equal(handTradeAction({ ...base, mode: "guard", alreadyTried: true }).kind, "wait");
  assert.equal(handTradeAction({ ...base, mode: "alert", alreadyTried: false }).kind, "wait");
  assert.equal(handTradeAction({ ...base, mode: "off", alreadyTried: false }).kind, "none");
});

test("hand mode from env defaults to alert", () => {
  assert.equal(handModeFromEnv(undefined), "alert"); // guard only when set (owner, Dec 17)
  assert.equal(handModeFromEnv("OFF"), "off");
  assert.equal(handModeFromEnv("nonsense"), "alert");
  assert.equal(handModeFromEnv("guard"), "guard");
});
