import { test } from "node:test";
import assert from "node:assert/strict";
import { RULE_SPECS, BOTS, accountTradesInMode, applyRulePatch, optionsStandards, resolveRules, validateRules } from "./liveGates.js";
import { STANDARDS } from "./options/liveReadiness.js";
import { propChecks, futuresChecks } from "./botModeRules.js";

test("every rule's default sits inside its allowed range, with a real floor", () => {
  for (const bot of BOTS) {
    for (const s of RULE_SPECS[bot]) {
      assert.ok(s.low <= s.default && s.default <= s.high, `${bot}.${s.key}`);
      // A min rule can't be loosened to nothing; a max rule can't be loosened without limit.
      if (s.kind === "min") assert.ok(s.low > 0, `${bot}.${s.key} floor`);
      else assert.ok(s.high <= s.default * 1.5 + 1e-9, `${bot}.${s.key} ceiling`);
    }
  }
});

test("resolveRules: defaults, owner values, and clamping into the range", () => {
  const d = resolveRules("crypto", null);
  assert.equal(d.values.minTrades, 50);
  assert.deepEqual(d.custom, []);
  const c = resolveRules("crypto", { minTrades: 80, minProfitFactor: 0.5, maxDrawdownPct: 99, junk: 3 });
  assert.equal(c.values.minTrades, 80);
  assert.equal(c.values.minProfitFactor, 1.1, "clamped up to the floor");
  assert.equal(c.values.maxDrawdownPct, 30, "clamped down to the ceiling");
  assert.deepEqual(c.custom.sort(), ["maxDrawdownPct", "minProfitFactor", "minTrades"]);
  assert.equal("junk" in c.values, false);
});

test("validateRules: stricter is fine, looser than the floor is refused, null resets", () => {
  const ok = validateRules("futures", { minTrades: 60, minWinRate: 45, maxDrawdownPct: 8 });
  assert.deepEqual(ok.problems, []);
  const bad = validateRules("futures", { minProfitFactor: 1.0, maxDrawdownPct: 40, nope: 1, minDays: "5" });
  assert.equal(bad.problems.length, 4, bad.problems.join(" | "));
  assert.match(bad.problems.join(" "), /can't be looser than 1.15/);
  const reset = validateRules("crypto", { minTrades: null });
  assert.deepEqual(reset.clean, { minTrades: null });
  assert.deepEqual(applyRulePatch({ minTrades: 80, minDays: 10 }, reset.clean), { minDays: 10 });
});

test("options rules map onto each horizon's standards", () => {
  const v = resolveRules("options", { "0dte.minTrades": 30, "swing.minProfitFactor": 2 }).values;
  const s = optionsStandards(v);
  assert.equal(s["0dte"].minTrades, 30);
  assert.equal(s.swing.minProfitFactor, 2);
  assert.equal(s.day.minTrades, STANDARDS.day.minTrades);
  assert.equal(s["0dte"].minFillRate, STANDARDS["0dte"].minFillRate, "non-adjustable standards keep their value");
});

test("accounts per mode: futures by environment, prop evaluations in demo and funded only in live", () => {
  const modes = (f: "demo" | "live", p: "demo" | "live") => ({ futures: f, prop: p });
  assert.equal(accountTradesInMode({ environment: "demo" }, modes("demo", "live")), true);
  assert.equal(accountTradesInMode({ environment: "demo" }, modes("live", "demo")), true, "demo switched back on keeps testing while Futures is LIVE");
  assert.equal(accountTradesInMode({ environment: "live" }, modes("demo", "live")), false);
  assert.equal(accountTradesInMode({ environment: "live" }, modes("live", "demo")), true);
  const evalAcct = { environment: "demo", propFirm: "lucid", propPhase: "eval" };
  const funded = { environment: "demo", propFirm: "lucid", propPhase: "funded" };
  const direct = { environment: "demo", propFirm: "lucid", propPhase: "eval", propPlan: "direct" };
  // Prop accounts ignore the Futures switch entirely.
  assert.equal(accountTradesInMode(evalAcct, modes("live", "demo")), true);
  assert.equal(accountTradesInMode(funded, modes("demo", "demo")), false);
  assert.equal(accountTradesInMode(direct, modes("demo", "demo")), false);
  assert.equal(accountTradesInMode(funded, modes("demo", "live")), true);
});

test("checks follow the owner's thresholds", () => {
  const now = Date.parse("2026-12-31T00:00:00Z");
  const trades = Array.from({ length: 25 }, (_, i) => ({ pnl: i % 2 ? 300 : -150, closedAt: new Date(now - (25 - i) * 86_400_000) }));
  const def = propChecks(trades, 50_000, now);
  assert.equal(def.every((c) => c.done), true, JSON.stringify(def));
  const strict = propChecks(trades, 50_000, now, { minTrades: 40 });
  assert.equal(strict.find((c) => c.key === "trades")!.done, false);
  const f = futuresChecks(trades, 50_000, 1, now, { minWinRate: 60 });
  assert.equal(f.find((c) => c.key === "winrate")!.done, false, "48% wins < 60% required");
  assert.match(f.find((c) => c.key === "winrate")!.value, /\/ 60%/);
});
