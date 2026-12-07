import { test } from "node:test";
import assert from "node:assert/strict";
import { dayTotals, gradeTrade, reviewTrade } from "./journal.js";

test("grades weigh outcome and process", () => {
  assert.equal(gradeTrade({ r: 2.4, exitReason: "target", win: true }), "A");
  assert.equal(gradeTrade({ r: 1.2, exitReason: "trail", win: true }), "B");
  assert.equal(gradeTrade({ r: -1, exitReason: "stop", win: false }), "C"); // planned loss
  assert.equal(gradeTrade({ r: -1.6, exitReason: "stop", win: false }), "F"); // lost more than planned
  assert.equal(gradeTrade({ r: 0.3, mfeR: 2, exitReason: "trail", win: true }), "C"); // gave back most of 2R
});

test("review explains the trade and suggests a next step", () => {
  const fast = reviewTrade({ source: "genesisfx", r: -1, exitReason: "stop", holdMinutes: 8, pnlText: "−$50.00", win: false, estimated: true });
  assert.match(fast.review.join(" "), /Stopped out fast/);
  assert.match(fast.next, /retest candle/);
  const big = reviewTrade({ source: "genesisfx", r: -1.5, exitReason: "stop", holdMinutes: 60, pnlText: "−$75.00", win: false, estimated: false });
  assert.match(big.next, /news/);
  const tgt = reviewTrade({ source: "genesisfx", r: 2, exitReason: "target", holdMinutes: 90, pnlText: "+$100.00", win: true, estimated: false });
  assert.match(tgt.next, /Repeat/);
});

test("day totals group by the viewer's time zone", () => {
  // 03:00 UTC on Dec 8 is still Dec 7 in Chicago.
  const d = dayTotals(
    [
      { closedAt: "2026-12-08T03:00:00.000Z", pnlUsd: 50 },
      { closedAt: "2026-12-07T15:00:00.000Z", pnlUsd: -20 },
      { closedAt: "2026-12-08T18:00:00.000Z", pnlUsd: -10 },
    ],
    "America/Chicago",
  );
  assert.deepEqual(d["2026-12-07"], { pnlUsd: 30, trades: 2, wins: 1 });
  assert.deepEqual(d["2026-12-08"], { pnlUsd: -10, trades: 1, wins: 0 });
});
