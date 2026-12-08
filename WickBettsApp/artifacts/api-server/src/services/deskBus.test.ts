import { test } from "node:test";
import assert from "node:assert/strict";
import { _resetDesk, deskCheck, handoffs, marketOf, report } from "./deskBus.js";

test("markets: CFDs, futures contracts and ETFs map to one market", () => {
  assert.equal(marketOf("NAS100"), "nasdaq");
  assert.equal(marketOf("MNQZ6"), "nasdaq");
  assert.equal(marketOf("QQQ"), "nasdaq");
  assert.equal(marketOf("SPX"), "sp500");
  assert.equal(marketOf("XAUUSD"), "gold");
  assert.equal(marketOf("PEPE"), null);
});

test("no bot opens against another bot's position; concentration capped", () => {
  _resetDesk();
  report({ bot: "tradovate", accountId: "t", live: false, kind: "order", symbol: "NAS100", dir: "short", reason: "x" });
  const vs = deskCheck({ bot: "genesisfx", accountId: "g", live: false, symbol: "NAS100", dir: "long" });
  assert.equal(vs.ok, false);
  assert.match((vs as { reason: string }).reason, /Tradovate holds Nasdaq short/);
  // Live is separate from demo.
  assert.equal(deskCheck({ bot: "genesisfx", accountId: "g", live: true, symbol: "NAS100", dir: "long" }).ok, true);
  // Same side: allowed, with a note, up to the cap.
  const with1 = deskCheck({ bot: "options", accountId: "o", live: false, symbol: "QQQ", dir: "short" });
  assert.equal(with1.ok, true);
  assert.match((with1 as { note: string }).note, /Tradovate also short/);
  report({ bot: "genesisfx", accountId: "g", live: false, kind: "order", symbol: "NAS100", dir: "short", reason: "y" });
  assert.equal(deskCheck({ bot: "options", accountId: "o", live: false, symbol: "QQQ", dir: "short" }).ok, false);
  // A close frees the market.
  report({ bot: "tradovate", accountId: "t", live: false, kind: "close", symbol: "NAS100", dir: "short", reason: "z" });
  assert.equal(deskCheck({ bot: "options", accountId: "o", live: false, symbol: "QQQ", dir: "short" }).ok, true);
});

test("futures orders and signals are handed to the options desk", () => {
  _resetDesk();
  const t0 = Date.now();
  report({ bot: "genesisfx", accountId: "g", live: false, kind: "order", symbol: "XAUUSD", dir: "long", entry: 3800, stop: 3780, target: 3840, reason: "hammer at support" });
  report({ bot: "genesisfx", accountId: "g", live: false, kind: "signal", symbol: "GBPJPY", dir: "long", reason: "no ETF" });
  const h = handoffs(t0 - 1000, false);
  assert.equal(h.length, 1);
  assert.equal(h[0]!.market, "gold");
  assert.equal(handoffs(t0 - 1000, true).length, 0);
});
