import { test } from "node:test";
import assert from "node:assert/strict";
import { contractsFor, instrumentId, limitFor, parseOcc, quoteOf, reviewVerdict, spreadTooWide } from "./codeDeskMath.js";
import { withRealRules } from "../options/realRules.js";

test("OCC symbols parse into chain, expiry, type and strike", () => {
  assert.deepEqual(parseOcc("SPY261219C00600000"), { underlying: "SPY", expiration: "2026-12-19", type: "call", strike: 600 });
  assert.deepEqual(parseOcc("SPXW261215P06805000"), { underlying: "SPXW", expiration: "2026-12-15", type: "put", strike: 6805 });
  assert.equal(parseOcc("nonsense"), null);
});

test("limits sit between mid and the touch, on the tick; sizing fits cap and buying power", () => {
  assert.equal(limitFor("buy", 7.76, 7.79), 7.8, "≥$3: nickel tick, rounded up for a buy, still near the ask");
  assert.equal(limitFor("buy", 0.07, 0.08), 0.08);
  assert.equal(limitFor("sell", 1.0, 1.1), 1.03);
  assert.equal(limitFor("buy", 1, 0), null);
  assert.equal(contractsFor(2.1, 500, 1000), 2);
  assert.equal(contractsFor(2.1, 500, 150), 0, "can't afford one contract: skip");
  assert.equal(contractsFor(0.08, 500, null, 10), 10, "capped at 10 contracts");
  assert.equal(spreadTooWide(1.0, 1.05), false);
  assert.equal(spreadTooWide(1.0, 1.4), true);
});

test("Robinhood review: alerts stop the order; in-app approval is passed on", () => {
  assert.deepEqual(reviewVerdict({ order_checks: [], customer_approval_required: true }), { ok: true, approvalInApp: true, why: "review passed; Robinhood asks you to approve it in the app" });
  const bad = reviewVerdict({ order_checks: [{ message: "Insufficient buying power" }] });
  assert.equal(bad.ok, false);
  assert.match(bad.why, /Insufficient buying power/);
});

test("finds the instrument id and quote in Robinhood's answers", () => {
  const occ = parseOcc("SPY261219C00600000")!;
  assert.equal(instrumentId({ results: [{ id: "x", strike_price: "595.0000", type: "call", expiration_date: "2026-12-19" }, { id: "y", strike_price: "600.0000", type: "call", expiration_date: "2026-12-19" }] }, occ), "y");
  assert.deepEqual(quoteOf({ results: [{ bid_price: "1.20", ask_price: "1.25" }] }), { bid: 1.2, ask: 1.25 });
});

test("options lanes use the Futures weights: real paper fills outrank the backtest", () => {
  const losing = Array.from({ length: 12 }, () => ({ pnl: -20, r: -0.5 }));
  assert.equal(withRealRules({ stage: "proven", why: "bt" }, losing, 0.3).stage, "retired", "losing real trades bench a proven lane");
  const winning = Array.from({ length: 16 }, (_, i) => ({ pnl: i % 3 ? 30 : -15, r: i % 3 ? 0.6 : -0.3 }));
  assert.equal(withRealRules({ stage: "paper", why: "bt" }, winning, 0.1).stage, "proven", "15+ winning real trades promote");
  assert.equal(withRealRules({ stage: "study", why: "x" }, losing, 0).stage, "study");
});
