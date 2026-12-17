import { test } from "node:test";
import assert from "node:assert/strict";
import { drivers, journalCsv, parseReview, reviewOf } from "./tradeReview.js";

test("reviews: tags, strategy and note, cleaned", () => {
  const r = parseReview({ emotions: ["Impatience", " Impatience ", "Revenge trading", "", 3], strategy: "  Key-level reversal ", note: "chased it" });
  assert.ok(r.ok);
  if (r.ok) {
    assert.deepEqual(r.review.emotions, ["Impatience", "Revenge trading", "3"]);
    assert.equal(r.review.strategy, "Key-level reversal");
  }
  assert.equal(parseReview({}).ok, false);
  assert.equal(reviewOf({ review: { emotions: ["FOMO"] } })!.emotions[0], "FOMO");
  assert.equal(reviewOf(null), null);
});

test("what drove your trades: P&L per emotion and per strategy, worst first", () => {
  const rv = (emotions: string[]) => ({ emotions, strategy: null, note: "", reviewedAt: "" });
  const d = drivers([
    { pnlUsd: -100, strategyTag: "Opened by hand", tradeReview: rv(["Impatience"]) },
    { pnlUsd: -50, strategyTag: "Opened by hand", tradeReview: rv(["Impatience", "FOMO"]) },
    { pnlUsd: 30, strategyTag: "50 SMA bounce", tradeReview: null },
  ]);
  assert.deepEqual(d.emotions[0], { tag: "Impatience", trades: 2, pnlUsd: -150 });
  assert.deepEqual(d.strategy.map((x) => x.tag), ["Opened by hand", "50 SMA bounce"]);
});

test("CSV quotes commas and quotes", () => {
  const csv = journalCsv([{ symbol: "XAUUSD", note: 'said "wait", then went' }]);
  assert.match(csv, /"said ""wait"", then went"/);
  assert.equal(csv.split("\n")[0]!.split(",")[0], "closedAt");
});
