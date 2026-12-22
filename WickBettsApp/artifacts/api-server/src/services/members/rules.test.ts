import { test } from "node:test";
import assert from "node:assert/strict";
import {
  allConfirmed,
  backtestRules,
  evaluateRules,
  nyClock,
  orderPreview,
  paperQuantity,
  ruleChecklist,
  validateRules,
  type MemberRules,
  type VBar,
} from "./rules.js";

const base = {
  timeframe: "1H",
  direction: "long",
  entry: [{ kind: "breakout", lookback: 5 }],
  exits: { stop: { kind: "pct", pct: 2 }, takeProfit: { kind: "r", r: 2 } },
};

const ok = (raw: unknown, opts?: { allowPlaybook?: boolean }) => {
  const v = validateRules(raw, opts);
  if (!v.ok) assert.fail(v.errors.join("; "));
  return v.rules;
};

test("valid rules pass through unchanged, nothing filled in", () => {
  const r = ok(base);
  assert.deepEqual(r, base);
});

test("a stop loss is required", () => {
  const v = validateRules({ ...base, exits: { takeProfit: { kind: "r", r: 2 } } });
  assert.equal(v.ok, false);
  assert.match(!v.ok ? v.errors.join() : "", /stop loss is required/);
});

test("no defaults: a block missing a number is an error, not a default", () => {
  const v = validateRules({ ...base, entry: [{ kind: "ma_cross", fast: 9, maType: "ema" }] });
  assert.equal(v.ok, false);
});

test("needs a trigger block, not only filters", () => {
  const v = validateRules({ ...base, entry: [{ kind: "rsi", period: 14, op: "below", level: 30 }] });
  assert.equal(v.ok, false);
  assert.match(!v.ok ? v.errors.join() : "", /trigger/);
});

test("playbook blocks only on template copies", () => {
  const raw = { ...base, entry: [{ kind: "playbook", key: "ema_1h" }], exits: { stop: { kind: "playbook" } } };
  assert.equal(validateRules(raw).ok, false);
  assert.equal(validateRules(raw, { allowPlaybook: true }).ok, true);
  // Pattern playbooks need the multi-timeframe replay: not offered as templates.
  assert.equal(validateRules({ ...raw, entry: [{ kind: "playbook", key: "pattern_1h" }] }, { allowPlaybook: true }).ok, false);
});

test("fast must be shorter than slow; ORB needs an intraday timeframe", () => {
  assert.equal(validateRules({ ...base, entry: [{ kind: "ma_cross", fast: 50, slow: 20, maType: "sma" }] }).ok, false);
  assert.equal(validateRules({ ...base, timeframe: "1D", entry: [{ kind: "opening_range_break", minutes: 30 }] }).ok, false);
});

test("checklist covers every rule plus safety and approval; adoption needs all of them", () => {
  const r = ok({ ...base, entry: [...base.entry, { kind: "rsi", period: 14, op: "above", level: 55 }] });
  const items = ruleChecklist(r);
  assert.ok(items.some((i) => i.key === "approval"));
  assert.ok(items.some((i) => i.key === "safety"));
  assert.equal(allConfirmed(r, items.slice(1).map((i) => i.key)), false);
  assert.equal(allConfirmed(r, items.map((i) => i.key)), true);
});

// Hourly bars, flat then a breakout.
function bars(closes: number[], start = Date.UTC(2026, 10, 2, 14, 0)): VBar[] {
  return closes.map((c, i) => ({ t: start + i * 3_600_000, o: c, h: c + 0.5, l: c - 0.5, c, v: 100 }));
}

test("breakout fires once on the breaking bar with the member's stop and target", () => {
  const r = ok(base);
  const closes = [100, 100.2, 99.8, 100.1, 99.9, 100, 100.1, 102];
  const idea = evaluateRules(bars(closes), r);
  assert.ok(idea);
  assert.equal(idea!.side, "buy");
  assert.equal(idea!.stopDistance, 102 * 0.02);
  assert.equal(idea!.targetDistance, 2 * 102 * 0.02);
  // One bar later, still above the level, no fresh break → no new signal.
  assert.equal(evaluateRules(bars([...closes, 102.3]), r), null);
});

test("filters must agree; shorts mirror RSI", () => {
  const r = ok({ ...base, direction: "both", entry: [{ kind: "breakout", lookback: 5 }, { kind: "rsi", period: 3, op: "above", level: 90 }] });
  // A gentle break: RSI(3) won't be above 90 → no long.
  const gentle = [100, 100.4, 100.1, 100.3, 100.2, 100.5, 100.3, 100.6];
  assert.equal(evaluateRules(bars(gentle), r), null);
  // A sharp breakdown: shorts read RSI below 10.
  const down = [100, 100.1, 99.9, 100, 100.1, 99.9, 100, 94];
  const idea = evaluateRules(bars(down), ok({ ...base, direction: "both", entry: [{ kind: "breakout", lookback: 4 }, { kind: "rsi", period: 3, op: "above", level: 90 }] }));
  assert.equal(idea?.side, "sell");
});

test("opening range break uses New York time", () => {
  const r = ok({ ...base, timeframe: "15m", entry: [{ kind: "opening_range_break", minutes: 30 }] });
  // 2026-11-02 is a Monday; 9:30 ET = 14:30 UTC (EST).
  const open = Date.UTC(2026, 10, 2, 14, 30);
  assert.equal(nyClock(open).minutes, 9 * 60 + 30);
  const mk = (i: number, c: number, h = c + 0.2, l = c - 0.2): VBar => ({ t: open + i * 900_000, o: c, h, l, c, v: 1 });
  const series = [mk(0, 100, 101, 99), mk(1, 100.5, 100.9, 99.5), mk(2, 100.4), mk(3, 101.5)];
  const idea = evaluateRules(series, r);
  assert.equal(idea?.side, "buy");
  // The second close above the range is not a new break.
  assert.equal(evaluateRules([...series, mk(4, 101.8)], r), null);
});

test("backtest replays with the shared walk-forward and grades in R", async () => {
  const r: MemberRules = ok({ ...base, entry: [{ kind: "breakout", lookback: 10 }], exits: { stop: { kind: "pct", pct: 1 }, takeProfit: { kind: "r", r: 2 } } });
  const closes: number[] = [];
  let p = 100;
  for (let i = 0; i < 600; i++) {
    p += Math.sin(i / 9) * 0.6 + (i % 50 === 0 ? 2 : 0);
    closes.push(Number(p.toFixed(3)));
  }
  const res = await backtestRules(bars(closes), r, { now: Date.UTC(2026, 11, 13) });
  assert.ok(res.trades > 0);
  assert.equal(res.stats.trades, res.trades);
  for (const t of res.recent) assert.ok(Number.isFinite(t.r));
});

test("paper size from the risk level; preview has entry, stop, break-even and target", () => {
  assert.deepEqual(paperQuantity(10_000, "medium", 2), { quantity: 250, riskUsd: 500 });
  assert.equal(paperQuantity(10_000, null, 2), null);
  const small = paperQuantity(1_000, "low", 900);
  assert.ok(small && small.quantity < 1 && small.quantity > 0);
  const rows = orderPreview("buy", 100, 2, 4);
  assert.deepEqual(rows.map((r) => r.label), ["Target", "Stop to break-even at", "Entry (approx.)", "Stop", "Trail"]);
  assert.equal(rows[0]!.value, 104);
  assert.equal(rows[1]!.value, 100.8);
  assert.equal(rows[3]!.value, 98);
});
