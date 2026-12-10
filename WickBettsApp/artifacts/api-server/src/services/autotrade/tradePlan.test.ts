import { test } from "node:test";
import assert from "node:assert/strict";
import { biasLabel, briefSections, fmtPrice, ideaSections, orderPlanSections, orderPreview, orderPushBody, planNumbers } from "./tradePlan.js";
import { alertFor } from "./alerts.js";
import { parseAnalystReport, parsePlan } from "./analyst.js";

test("plan numbers: distances, R:R, 1R and money for a short", () => {
  const n = planNumbers({
    account: "a", live: false, symbol: "NAS100", side: "sell", lots: 1, currency: "USD",
    entry: 21000, stopLoss: 21050, takeProfit: 20875, equity: 25_000, riskAmount: 250,
    strategy: { label: "EMA cross", timeframe: "1h", reason: "x" },
  });
  assert.equal(n.stopDistance, 50);
  assert.equal(n.targetDistance, 125);
  assert.equal(n.rewardRisk, 2.5);
  assert.equal(n.oneR, 20950);
  assert.equal(n.riskPctOfEquity, 1);
  assert.equal(n.rewardAmount, 625);
});

test("formatting", () => {
  assert.equal(fmtPrice(21000), "21,000.00");
  assert.equal(fmtPrice(193.456), "193.456");
  assert.equal(fmtPrice(null), "—");
  assert.equal(biasLabel(0.6), "Strongly bullish");
  assert.equal(biasLabel(0.05), "Neutral");
  assert.equal(biasLabel(-0.3), "Bearish");
});

test("analyst plans are kept only if sane", () => {
  const good = parsePlan({ direction: "long", entryLow: 2645, entryHigh: 2652, stop: 2638, target1: 2662, target2: 2675 }, 2650);
  assert.equal(good?.target2, 2675);
  // Swapped entry bounds are fixed; single entry price allowed.
  assert.equal(parsePlan({ direction: "short", entryLow: 21010, entryHigh: 20990, stop: 21080, target1: 20900 }, 21000)?.entryLow, 20990);
  assert.equal(parsePlan({ direction: "short", entryHigh: 21000, stop: 21080, target1: 20900 }, 21000)?.entryLow, 21000);
  // Wrong order, too far from price, missing price, junk.
  assert.equal(parsePlan({ direction: "long", entryLow: 2645, entryHigh: 2652, stop: 2660, target1: 2670 }, 2650), undefined);
  assert.equal(parsePlan({ direction: "long", entryLow: 2645, entryHigh: 2652, stop: 2600, target1: 3000 }, 2650), undefined);
  assert.equal(parsePlan({ direction: "long", entryLow: 2645, entryHigh: 2652, stop: 2638, target1: 2662, target2: 2655 }, 2650), undefined);
  assert.equal(parsePlan({ direction: "long", entryLow: 2645, stop: 2638, target1: 2662 }, undefined), undefined);
  assert.equal(parsePlan({ direction: "up" }, 2650), undefined);
  assert.equal(parsePlan({ direction: "Stand aside" }, 2650)?.direction, "stand aside");
});

test("daily brief email lists every bias, plan targets, levels, events and option targets", () => {
  const sym = (bias: number, plan?: unknown) => ({ bias, confidence: 0.6, rationale: "r", keyLevels: "k", plan });
  const dossier = (symbol: string, price: number) => ({
    symbol, name: symbol, price, change24hPct: 0, change5dPct: 0, vsEma50Pct: 0, vsEma200Pct: 0, rsi14h: 50, atrPct: 0.2,
    support: [{ level: price * 0.99, touches: 3 }], resistance: [{ level: price * 1.01, touches: 2 }], openGaps: [], dayHigh: null, dayLow: null,
  });
  const report = parseAnalystReport(
    {
      regime: "Risk-on trend",
      summary: "Stocks firm.",
      relationships: "Dollar/gold holding.",
      risks: ["CPI Thursday"],
      symbols: {
        NAS100: sym(0.4, { direction: "long", entryLow: 20950, entryHigh: 21000, stop: 20880, target1: 21150, target2: 21300 }),
        XAUUSD: sym(-0.3, { direction: "short", entryLow: 2650, entryHigh: 2655, stop: 2670, target1: 2630 }),
        GBPJPY: sym(0, { direction: "stand aside" }),
      },
    },
    "daily",
    Date.UTC(2026, 11, 7, 12),
    "m",
    [dossier("NAS100", 21000), dossier("XAUUSD", 2652), dossier("GBPJPY", 193.5)] as never,
  )!;
  assert.ok(report);
  assert.equal(report.symbols.NAS100?.plan?.target2, 21300);
  const sections = briefSections(report, {
    coordinator: { NAS100: { bias: 0.35, confidence: 1 } },
    events: [{ name: "US CPI", at: Date.UTC(2026, 11, 10, 13, 30), approximate: false }],
    ideas: [
      {
        id: "i", ticker: "NVDA", group: "Semiconductors", direction: "Long", optionType: "Call", contract: "NVDA 270115 150 C",
        expiration: "Jan 15", dte: 40, strike: 150, premium: 4.2, bid: 4.1, ask: 4.3, iv: 0.45, delta: 0.52, gamma: 0, theta: 0, vega: 0,
        openInterest: 1000, underlying: { price: 146, target: 156, stop: 140 }, option: { target: 8.1, stop: 2.2 }, score: 0.7,
        reasons: ["Semis leading"], contextNote: null, publishedSignalId: null,
      },
    ],
    sectorHeadline: "Leading: Semiconductors.",
  });
  const text = JSON.stringify(sections);
  for (const want of ["Biases", "NAS100", "rules +0.35", "21,300.00", "AI target 1", "Stand aside", "Resistance", "US CPI", "Underlying target", "$156.00", "Option target", "$8.10"]) {
    assert.ok(text.includes(want), `missing ${want}`);
  }
  assert.equal(ideaSections([], null).length, 0);
});

test("order preview: entry, stop, break-even trigger, trail and target, in chart order", () => {
  // The XAUUSD long: 0.02 @ 3833.18, stop 18 below, target 2R above.
  const plan = {
    account: "GenesisFX demo", live: false, symbol: "XAUUSD", side: "buy" as const, lots: 0.02, currency: "USD",
    entry: 3833.18, stopLoss: 3815.18, takeProfit: 3869.18, equity: 500, riskAmount: 36,
    strategy: { label: "Pattern → 5m entry", timeframe: "1H → 5m", reason: "x" },
  };
  const pv = orderPreview(plan);
  assert.deepEqual(pv.rows.slice(0, 4).map((r) => r[0]), ["Target (take profit)", "Break-even trigger", "Entry", "Stop loss (at the broker)"]);
  assert.equal(pv.beAt.toFixed(2), "3840.38"); // 20% of the 36-point move to the target
  assert.match(pv.rows[1]![1], /stop moves to 3,834.08/);
  assert.match(pv.rows[3]![1], /3,815.18.*−1R/);
  assert.ok(pv.rows.some((r) => r[0] === "Trailing stop"));
  assert.equal(orderPlanSections(plan)[0]!.heading, "Order preview");
  assert.match(orderPushBody(plan), /stop 3,815.18, break-even at 3,840.38, trail 18.000 behind, target 3,869.18/);
  // A short lists the stop on top.
  const short = orderPreview({ ...plan, side: "sell", stopLoss: 3851.18, takeProfit: 3797.18 });
  assert.equal(short.rows[0]![0], "Stop loss (at the broker)");
});

test("protection events alert loudly", () => {
  const acct = { id: "a", label: "GenesisFX demo", environment: "demo" };
  const enforced = alertFor({ kind: "stop_enforced", symbol: "XAUUSD", side: "buy", stopLoss: 3815.49, message: "Price 3762 is through the stop 3815.49" }, acct)!;
  assert.equal(enforced.level, "critical");
  assert.match(enforced.title, /Stop enforced: XAUUSD closed at market/);
  assert.equal(alertFor({ kind: "stop_set", symbol: "XAUUSD", message: "no stop" }, acct)!.level, "critical");
  assert.equal(alertFor({ kind: "protect_failed", symbol: "XAUUSD", message: "x" }, acct)!.level, "critical");
  assert.equal(alertFor({ kind: "stop_adopted", symbol: "XAUUSD", message: "x" }, acct)!.level, "warning");
});
