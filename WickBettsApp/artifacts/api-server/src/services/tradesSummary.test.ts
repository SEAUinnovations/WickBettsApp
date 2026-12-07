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
