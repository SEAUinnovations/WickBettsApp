import { test } from "node:test";
import assert from "node:assert/strict";
import { categoryOf, summarize, type DashboardTrade } from "./tradesSummary.js";

test("GenesisFX instruments split into futures and crypto", () => {
  assert.equal(categoryOf("US100.cash"), "futures");
  assert.equal(categoryOf("XAUUSD"), "futures");
  assert.equal(categoryOf("GBPJPY"), "futures");
  assert.equal(categoryOf("BTCUSD"), "crypto");
  assert.equal(categoryOf("ETHUSD.x"), "crypto");
  assert.equal(categoryOf("DOGEUSD"), "crypto");
});

test("filter picks rows; totals always show both categories", () => {
  const t = (category: "futures" | "crypto", pnlUsd: number): DashboardTrade => ({
    id: Math.random().toString(), category, source: category === "crypto" ? "pumpfun" : "genesisfx", account: "a", live: false,
    symbol: "X", name: "X", side: "long", size: "1", entry: 1, current: 1, pnlUsd, pnlPct: 0, openedAt: null,
  });
  const all = [t("futures", 120), t("futures", -20), t("crypto", 35), t("crypto", -50)];
  const crypto = summarize(all, "crypto");
  assert.equal(crypto.rows.length, 2);
  assert.equal(crypto.totals.unrealizedUsd, -15);
  assert.equal(crypto.totals.winners, 1);
  assert.equal(crypto.totals.byCategory.futures.unrealizedUsd, 100);
  assert.equal(summarize(all, "all").totals.unrealizedUsd, 85);
});

test("stop and target in money: from the live P&L, else lots × contract size", async () => {
  const { moneyAt, moneyPerPoint } = await import("./tradesSummary.js");
  // Long 0.05 NAS100 (contract 1? use P&L): +20 points made +$1.00 → $0.05 a point.
  const k = moneyPerPoint({ side: "long", entry: 21000, current: 21020, pnl: 1, lots: 0.05, contractSize: 1 });
  assert.equal(k, 0.05);
  assert.equal(moneyAt(20980, { side: "long", entry: 21000 }, k), -1);
  assert.equal(moneyAt(21060, { side: "long", entry: 21000 }, k), 3);
  // Short with no movement yet: falls back to lots × contract size.
  const k2 = moneyPerPoint({ side: "short", entry: 2000, current: 2000, pnl: 0, lots: 0.1, contractSize: 100 });
  assert.equal(k2, 10);
  assert.equal(moneyAt(2010, { side: "short", entry: 2000 }, k2), -100);
  assert.equal(moneyAt(null, { side: "short", entry: 2000 }, k2), null);
});
