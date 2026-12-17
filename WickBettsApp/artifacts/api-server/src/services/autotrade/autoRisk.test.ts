import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AUTO_LIMITS,
  autoRiskPlan,
  autoUnlockBalance,
  costedStop,
  drawdownFactor,
  lossesInARow,
  marketMinCheck,
  nextPeak,
  spreadCheck,
  tierFor,
} from "./autoRisk.js";
import { sizePosition } from "./risk.js";

const plan = (cash: number, extra: Partial<Parameters<typeof autoRiskPlan>[0]> = {}) =>
  autoRiskPlan({ cash, peakCash: cash, lossesInARow: 0, settingPct: 10, settingSessionLossPct: 30, settingMaxOpen: 3, ...extra });

test("tiers follow the cash", () => {
  assert.equal(tierFor(78.79).riskPct, 2);
  assert.equal(tierFor(500).riskPct, 1.5);
  assert.equal(tierFor(2_500).riskPct, 1);
  assert.equal(tierFor(50_000).riskPct, 0.75);
});

test("a 10% setting on a $190 account trades at 2%, 1 open, 6% session stop", () => {
  const p = plan(190);
  assert.equal(p.riskPct, 2);
  assert.equal(p.maxOpen, 1);
  assert.equal(p.sessionLossPct, 6);
  assert.equal(p.block, null);
});

test("never above the account's own setting", () => {
  assert.equal(plan(190, { settingPct: 1 }).riskPct, 1);
  assert.equal(plan(190, { settingSessionLossPct: 4 }).sessionLossPct, 4);
});

test("drawdown from peak cuts risk, then blocks", () => {
  assert.equal(drawdownFactor(5), 1);
  assert.equal(plan(170, { peakCash: 190 }).riskPct, 1); // −10.5% → half
  assert.equal(plan(150, { peakCash: 190 }).riskPct, 0.5); // −21% → quarter
  const p = plan(78.79, { peakCash: 190 }); // −58.5%
  assert.equal(p.riskPct, 0);
  assert.match(p.block ?? "", /no new trades/);
});

test("three losses in a row halve the risk", () => {
  assert.equal(lossesInARow([5, -1, -2, -3]), 3);
  assert.equal(lossesInARow([-1, -2, 4]), 0);
  assert.equal(plan(190, { lossesInARow: 3 }).riskPct, 1);
});

test("open trades stay inside the 4% open-risk budget", () => {
  const p = plan(5_000, { settingMaxOpen: 10 }); // 1% tier → 3 open (tier), budget allows 4
  assert.equal(p.maxOpen, 3);
  const q = plan(1_000, { settingMaxOpen: 10, lossesInARow: 0 }); // 1.5% → tier 2, budget 2
  assert.equal(q.maxOpen, 2);
});

test("spread over 15% of the stop is skipped", () => {
  assert.equal(spreadCheck(0.1, 1).ok, true);
  assert.equal(spreadCheck(0.2, 1).ok, false);
});

test("sizing counts spread and slippage, and skips gold on a small account", () => {
  // Gold, $11.86 stop, $0.30 spread, 0.01 lots = 1 oz.
  const stop = costedStop(11.86, 0.3);
  assert.ok(Math.abs(stop - (11.86 + 0.3 + 11.86 * AUTO_LIMITS.slippageOfStop)) < 1e-9);
  const s = sizePosition({ equity: 190, riskPerTradePct: 2, stopDistance: stop, contractSize: 100, maxLotsPerOrder: 1 });
  assert.equal(s.ok, false); // 0.01 lots would lose ~$13.3, budget $3.80
});

test("unlock balance walks the tiers", () => {
  assert.equal(autoUnlockBalance(2), 100); // $2 at 2% → $100
  assert.equal(autoUnlockBalance(13.34), 890); // above $500 → 1.5%
  assert.equal(autoUnlockBalance(53), 5_300); // gold with a $53 stop → 1% tier
});

test("peak only rises", () => {
  assert.equal(nextPeak(null, 100), 100);
  assert.equal(nextPeak(190, 120), 190);
  assert.equal(nextPeak(190, 200), 200);
});

test("gold and NAS100 need $500 cash", () => {
  assert.equal(marketMinCheck("XAUUSD", 78.79).ok, true);
  assert.equal(marketMinCheck("NAS100", 150.97).ok, true);
  assert.equal(marketMinCheck("NAS100", 500).ok, true);
  assert.equal(marketMinCheck("GBPJPY", 78.79).ok, true);
});

test("aggressive: 10% on a small account, one trade at a time, session stop after two losses", () => {
  const p = plan(190, { mode: "aggressive" });
  assert.equal(p.riskPct, 10);
  assert.equal(p.maxOpen, 1);
  assert.equal(p.sessionLossPct, 20);
});

test("aggressive steps down as the account grows", () => {
  assert.equal(plan(2_500, { mode: "aggressive" }).riskPct, 7.5);
  assert.equal(plan(2_500, { mode: "aggressive" }).maxOpen, 2);
  assert.equal(plan(8_000, { mode: "aggressive" }).riskPct, 5);
  assert.equal(plan(50_000, { mode: "aggressive" }).riskPct, 3);
});

test("aggressive: two losses halve it, drawdown cuts at 20/35%, halts at 50%", () => {
  assert.equal(plan(190, { mode: "aggressive", lossesInARow: 2 }).riskPct, 5);
  assert.equal(plan(150, { mode: "aggressive", peakCash: 190 }).riskPct, 5); // −21%
  assert.equal(plan(120, { mode: "aggressive", peakCash: 190 }).riskPct, 2.5); // −37%
  const h = plan(90, { mode: "aggressive", peakCash: 190 }); // −53%
  assert.equal(h.riskPct, 0);
  assert.ok(h.block);
});

test("aggressive still never goes above the account's own setting", () => {
  assert.equal(plan(190, { mode: "aggressive", settingPct: 5 }).riskPct, 5);
});

test("Dec 15: drawdown measured on closed cash, and the halt lifts once cash comes back", async () => {
  const { autoRiskPlan, drawdownHaltLiftable } = await import("./autoRisk.js");
  // Open hand trades swing equity, closed cash unchanged: no drawdown.
  const p = autoRiskPlan({ cash: 265, ddCash: 394, peakCash: 394.38, lossesInARow: 0, settingPct: 2, settingSessionLossPct: 6, settingMaxOpen: 1 });
  assert.equal(p.block, null);
  assert.equal(drawdownHaltLiftable(265, 394.38), false, "still 32.7% down");
  assert.equal(drawdownHaltLiftable(330, 394.38), true, "16% down: back to ½ size, halt lifts");
  assert.equal(drawdownHaltLiftable(617, 394.38), true, "above the peak");
  assert.equal(drawdownHaltLiftable(240, 394.38, "aggressive"), false, "aggressive: 39% down");
  assert.equal(drawdownHaltLiftable(270, 394.38, "aggressive"), true, "aggressive: 31.5% down");
});

test("Dec 15: a $150.97 transfer out is not a losing session", async () => {
  const { sessionStartWithFlows } = await import("./autoRisk.js");
  const start = sessionStartWithFlows(919.25, -150.97);
  assert.equal(start, 768.28);
  assert.equal(Number((768.28 - start).toFixed(2)), 0, "equity 768.28 after the transfer: session flat, not −100.97");
});

// ── Edge-aware sizing (setupScore.ts → autoRisk.ts edgeSizing) ──
import { EDGE_FULL_SIZE, edgeSizing } from "./autoRisk.js";

test("auto risk sizes by the setup edge: half at the bar, full from +0.6", () => {
  assert.equal(edgeSizing({ e: 0.25, p: 0.6 }, 2, 0.25).scale, 0.5);
  assert.equal(edgeSizing({ e: EDGE_FULL_SIZE, p: 0.6 }, 2, 0.25).scale, 1);
  assert.equal(edgeSizing({ e: 0.9, p: 0.6 }, 2, 0.25).scale, 1);
  const mid = edgeSizing({ e: 0.425, p: 0.6 }, 2, 0.25).scale;
  assert.ok(Math.abs(mid - 0.75) < 1e-9);
});

test("auto risk never bets more than half the Kelly fraction", () => {
  // p 45%, 1:2 → f* = (0.9 − 0.55) / 2 = 0.175 → half-Kelly 8.75% of cash (under aggressive's 10%).
  assert.ok(Math.abs(edgeSizing({ e: 0.3, p: 0.45 }, 2, 0.25).kellyCapPct - 8.75) < 1e-9);
  // No positive expectancy: nothing.
  assert.equal(edgeSizing({ e: 0.3, p: 0.3 }, 2, 0.25).kellyCapPct, 0);
});

test("your own setup wins: a customized risk %, session limit and open count are used as set", async () => {
  const { customSettings } = await import("./autoRisk.js");
  const { RISK_PROFILES, floorRisk } = await import("./riskProfile.js");
  const aggr = RISK_PROFILES.aggressive;
  // Left at Aggressive's defaults (10% / 30% / 3): the cash tiers still decide.
  const dflt = customSettings({ riskPerTradePct: 10, maxDailyLossPct: 30, maxOpenPositions: 3 }, aggr);
  assert.deepEqual(dflt, { riskPct: false, sessionLoss: false, maxOpen: false });
  const tiered = plan(765, { mode: "aggressive", settingPct: 10, settingSessionLossPct: 30, settingMaxOpen: 3, custom: dflt });
  assert.equal(tiered.riskPct, 10);
  assert.equal(tiered.maxOpen, 1);
  // Set to 2% a trade, 8% session stop, 4 open: used as set (not lifted to the 10% floor, not tiered to 1 open).
  const mine = customSettings({ riskPerTradePct: 2, maxDailyLossPct: 8, maxOpenPositions: 4 }, aggr);
  assert.deepEqual(mine, { riskPct: true, sessionLoss: true, maxOpen: true });
  assert.equal(floorRisk(2, "aggressive", 10, mine.riskPct), 2);
  assert.equal(floorRisk(2, "aggressive", 10), 10);
  const p = plan(765, { mode: "aggressive", settingPct: 2, settingSessionLossPct: 8, settingMaxOpen: 4, custom: mine });
  assert.equal(p.riskPct, 2);
  assert.equal(p.sessionLossPct, 8);
  assert.equal(p.maxOpen, 4);
  assert.match(p.note, /your 2% setting/);
  // Protections still apply on top: a losing streak halves it, open risk stays inside the session limit.
  assert.equal(plan(765, { mode: "aggressive", settingPct: 2, settingSessionLossPct: 8, settingMaxOpen: 4, custom: mine, lossesInARow: 2 }).riskPct, 1);
  const tight = plan(765, { mode: "aggressive", settingPct: 4, settingSessionLossPct: 8, settingMaxOpen: 5, custom: { riskPct: true, sessionLoss: true, maxOpen: true } });
  assert.equal(tight.maxOpen, 2);
  // A fixed $ risk counts as your own.
  assert.equal(customSettings({ riskPerTradePct: 10, riskPerTradeAmount: 15, maxDailyLossPct: 30, maxOpenPositions: 3 }, aggr).riskPct, true);
  // Standard: a 1% setting on a $190 account stays 1% (as before) and is labelled yours.
  assert.match(plan(190, { settingPct: 1, custom: { riskPct: true } }).note, /your 1% setting/);
});
