import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSessionReview, reviewDue, type ReviewTrade } from "./sessionReview.js";

const t = (p: Partial<ReviewTrade>): ReviewTrade => ({ account: "WICKBOT", live: true, symbol: "XAUUSD", pnlUsd: 0, r: null, holdMinutes: 30, exitReason: "closed", hand: true, adjust: false, grade: "C", ...p });

test("session review: P&L from trades, transfers listed apart and never in the P&L", () => {
  const r = buildSessionReview({
    date: "2026-12-15",
    live: true,
    trades: [t({ pnlUsd: -14.05 }), t({ pnlUsd: -13.55 }), t({ pnlUsd: 120 }), t({ pnlUsd: 90 }), t({ pnlUsd: 60 }), t({ pnlUsd: -7.05, adjust: true, symbol: "cash" })],
    flows: [{ account: "WICKBOT", live: true, kind: "withdrawal", amount: 150.97 }],
    events: [{ account: "WICKBOT", kind: "resume", message: "Halt lifted" }],
  });
  assert.equal(r.trades, 5);
  assert.equal(r.wins, 3);
  assert.equal(r.pnlUsd, 235.35, "trades and the cash line, not the $150.97 transfer");
  assert.match(r.headline, /\+\$235\.35 on 5 trades \(3 won, 2 lost, 60%\)/);
  assert.equal(r.transfers.length, 1);
  assert.match(r.transfers[0]!, /Withdrawal \$150\.97 \(WICKBOT\) — money moved, not counted/);
  assert.ok(r.lessons.some((l) => /5 hand trades on XAUUSD/.test(l)));
  assert.ok(r.lines.some((l) => /resumed/.test(l)));
});

test("session review: demo and live apart; empty day", () => {
  const r = buildSessionReview({ date: "2026-12-15", live: false, trades: [t({ pnlUsd: 50 })], flows: [], events: [] });
  assert.equal(r.trades, 0);
  assert.match(r.headline, /no trades closed/);
});

test("review is due after 4:15 PM New York on weekdays", () => {
  assert.deepEqual(reviewDue(new Date("2026-12-15T21:20:00Z")), { due: true, date: "2026-12-15" });
  assert.equal(reviewDue(new Date("2026-12-15T21:00:00Z")).due, false);
  assert.equal(reviewDue(new Date("2026-12-19T22:00:00Z")).due, false, "Saturday");
});
