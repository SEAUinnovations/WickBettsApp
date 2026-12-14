import { test } from "node:test";
import assert from "node:assert/strict";
import { pickLaneSource, type LaneSourceCandidate } from "./laneSource.js";

const live = { id: "L", environment: "live", provider: "tradelocker", server: "GenFX", email: "me@x.com", propFirm: null, laneSourceAccountId: null };
const c = (o: Partial<LaneSourceCandidate>): LaneSourceCandidate => ({ id: "d", environment: "demo", provider: "tradelocker", server: "GenFx", email: "me@x.com", propFirm: null, gradedAt: 1, ...o });

test("live copies the graded demo on the same server, same email first", () => {
  const pick = pickLaneSource(live, [c({ id: "other", email: "o@x.com", gradedAt: 9 }), c({ id: "mine", gradedAt: 5 }), c({ id: "self", environment: "live" })]);
  assert.equal(pick?.id, "mine");
});

test("an explicit choice wins; prop accounts and demos never pick a source", () => {
  assert.equal(pickLaneSource({ ...live, laneSourceAccountId: "x" }, [c({ id: "mine" }), c({ id: "x", email: "z@x.com" })])?.id, "x");
  assert.equal(pickLaneSource({ ...live, environment: "demo" }, [c({})]), null);
  assert.equal(pickLaneSource({ ...live, propFirm: "lucid" }, [c({})]), null);
  assert.equal(pickLaneSource(live, [c({ id: "p", propFirm: "lucid" }), c({ id: "tv", provider: "tradovate" })]), null);
});

test("graded demos beat never-graded ones; other servers only as a fallback", () => {
  assert.equal(pickLaneSource(live, [c({ id: "new", gradedAt: 0 }), c({ id: "old", gradedAt: 3, email: "o@x.com" })])?.id, "old");
  assert.equal(pickLaneSource(live, [c({ id: "far", server: "Other" })])?.id, "far");
});

test("risk settings copy from demo to live; fixed $ risk becomes the same %", async () => {
  const { riskFieldsFrom } = await import("./laneSource.js");
  const demo = { riskProfile: "aggressive", riskPerTradePct: 10, riskPerTradeAmount: null, maxDailyLossPct: 30, maxOpenPositions: 6, maxTradesPerDay: 8, maxLotsPerOrder: 100, sessionStartUtc: "00:00", sessionEndUtc: "23:59", lastEquity: 239.21 };
  const r = riskFieldsFrom(demo);
  assert.equal(r.riskProfile, "aggressive");
  assert.equal(r.riskPerTradePct, 10);
  assert.equal(r.maxDailyLossPct, 30);
  assert.equal(r.maxOpenPositions, 6);
  assert.equal(r.sessionStartUtc, "00:00");
  const fixed = riskFieldsFrom({ ...demo, riskPerTradeAmount: 25, lastEquity: 500 });
  assert.equal(fixed.riskPerTradePct, 5);
  assert.equal(fixed.riskPerTradeAmount, null);
});
