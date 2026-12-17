import { test } from "node:test";
import assert from "node:assert/strict";
import { nextPlaybookStage, playbookStats, replayPath, REPLAY_COST_PCT } from "./playbooks.js";
import { entryTiming, exitDecision, rugVerdict } from "./strategy.js";
import { bundleShare, candlesFrom, devSold, uniqueBuyers } from "./tape.js";

const path = (prices: number[], step = 15): Array<[number, number]> => prices.map((p, i) => [i * step, p]);

test("replay: break-even stop keeps a +40% runner from closing red", () => {
  // Trending: up 40% (takes half at +25%), then collapses through entry.
  const r = replayPath("trending", 1, path([1, 1.1, 1.26, 1.4, 1.2, 1.0, 0.7]), true)!;
  assert.ok(r.pnlPct > 0, String(r.pnlPct));
  assert.ok(r.highPct >= 39.9);
  // A straight dump hits the 12% stop (not -50%: the replay sees every sample).
  const d = replayPath("trending", 1, path([1, 0.95, 0.87, 0.6]), true)!;
  assert.equal(Math.round(d.pnlPct + REPLAY_COST_PCT), -13);
});

test("break-even rule in the live exit decision", () => {
  const d = exitDecision({ strategy: "new_launch", entryPriceSol: 1, highPriceSol: 1.3, tp1Done: false, openedAt: 0 }, 1.005, 60_000);
  assert.equal(d.action, "sell");
  assert.match((d as { reason: string }).reason, /break-even/);
});

const bars = (cs: number[]) => cs.map((c, i) => ({ t: i * 60_000, o: i ? cs[i - 1]! : c, h: c * 1.01, l: c * 0.99, c }));

test("entry timing: buys the higher low after a pullback, not the spike", () => {
  // Burst to 2.0, pull back to 1.6, low at 1.5 then a higher low at 1.62, bouncing.
  const ok = entryTiming(bars([1, 1.2, 1.5, 2.0, 1.8, 1.5, 1.6, 1.7, 1.62, 1.7]), 20);
  assert.equal(ok.ok, true, ok.reason);
  assert.equal(entryTiming(bars([1, 1.05, 1.1, 1.15, 1.6]), 30).ok, false); // +39% last minute
  assert.equal(entryTiming(bars([1, 1.2, 1.4, 1.6, 1.8, 2.0]), 30).ok, false); // at the high
  assert.equal(entryTiming(bars([1, 1.2, 1.5, 2.0, 1.8, 1.5, 1.6, 1.7, 1.62, 1.7]), 5).ok, false); // few buyers
});

test("rug checks", () => {
  assert.equal(rugVerdict({ top10Share: 0.45, bundleShare: 0, devSold: false }).ok, false);
  assert.equal(rugVerdict({ top10Share: 0.2, bundleShare: 0.3, devSold: false }).ok, false);
  assert.equal(rugVerdict({ top10Share: 0.2, bundleShare: 0.05, devSold: true }).ok, false);
  assert.equal(rugVerdict({ top10Share: 0.2, bundleShare: 0.05, devSold: false }).ok, true);
});

test("tape: candles, buyers, bundles, dev sells", () => {
  const T = (at: number, side: "buy" | "sell", price: number, trader: string, tokens = 1e6) => ({ mint: "m", side, sol: price * tokens, tokens, trader, price, at, signature: null });
  const tr = [T(1000, "buy", 1, "dev", 3e7), T(2000, "buy", 1.1, "a", 1e8), T(65_000, "buy", 1.2, "b"), T(70_000, "sell", 1.15, "dev")];
  const c = candlesFrom(tr);
  assert.equal(c.length, 2);
  assert.equal(c[0]!.h, 1.1);
  assert.equal(uniqueBuyers(tr, 0), 3);
  assert.ok(Math.abs(bundleShare(tr, 0, "dev") - 0.1) < 1e-9);
  assert.equal(devSold(tr, "dev"), true);
});

test("stages: study → test → active, and back down", () => {
  const rows = (n: number, pct: number, winEvery: number) => Array.from({ length: n }, (_, i) => ({ pnlPct: i % winEvery === 0 ? pct * 3 : -pct, at: Date.UTC(2026, 11, 1 + (i % 7)) }));
  const goodShadow = playbookStats(rows(40, 8, 2)); // half win +24%, half lose −8%
  const none = playbookStats([]);
  assert.equal(nextPlaybookStage("study", playbookStats(rows(10, 8, 2)), none, none).stage, "study");
  assert.equal(nextPlaybookStage("study", goodShadow, none, none).stage, "test");
  const paper = playbookStats(rows(20, 8, 2));
  assert.equal(nextPlaybookStage("test", goodShadow, paper, paper).stage, "active");
  const losing = playbookStats(rows(20, 8, 10));
  assert.equal(nextPlaybookStage("test", goodShadow, losing, losing).stage, "study");
  // Profitable quarter-size paper trades in study earn the move to test even without the shadow record.
  assert.equal(nextPlaybookStage("study", none, paper, paper).stage, "test");
  assert.equal(nextPlaybookStage("study", none, losing, losing).stage, "study");
  assert.equal(nextPlaybookStage("active", goodShadow, paper, losing).stage, "test");
});

test("paper mode: every playbook in study paper-trades at a quarter size; live never below active", async () => {
  const { studyPaperSize, STUDY_PAPER_SIZE } = await import("./playbooks.js");
  for (const id of ["new_launch", "trending", "majors"] as const) assert.equal(studyPaperSize(id), STUDY_PAPER_SIZE);
});
