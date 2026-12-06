import { test } from "node:test";
import assert from "node:assert/strict";
import { factorFromAgreement, matchedReturns, pearson, readRelationships, statusOf } from "./relationships.js";
import { intermarketVeto, symbolView } from "./context.js";
import type { Bar } from "./strategy.js";

const H = 3_600_000;
const T0 = Date.UTC(2026, 9, 1);

/** Deterministic pseudo-random walk so tests are repeatable. */
function walk(n: number, seed: number): number[] {
  let x = seed;
  return Array.from({ length: n }, () => {
    x = (x * 16807) % 2147483647;
    return x / 2147483647 - 0.5;
  });
}
const toBars = (rets: number[], start = 100, hours?: (i: number) => boolean): Bar[] => {
  let p = start;
  const out: Bar[] = [];
  rets.forEach((r, i) => {
    p *= 1 + r * 0.01;
    if (!hours || hours(i)) out.push({ t: T0 + i * H, o: p, h: p, l: p, c: p });
  });
  return out;
};

test("pearson: perfect, inverse, none", () => {
  assert.equal(pearson([1, 2, 3], [2, 4, 6]), 1);
  assert.equal(pearson([1, 2, 3], [3, 2, 1]), -1);
  assert.equal(pearson([1, 1, 1], [1, 2, 3]), null);
});

test("matched returns only use hours both series traded, consecutively", () => {
  const a = toBars(walk(48, 3), 100, (i) => i % 24 >= 14 && i % 24 < 21); // US-session-only, like VIX
  const b = toBars(walk(48, 5)); // 24h, like gold
  const { xs, ys } = matchedReturns(a, b, T0, T0 + 48 * H);
  assert.equal(xs.length, ys.length);
  assert.equal(xs.length, 12); // 6 consecutive-hour returns per session × 2 days
});

test("agreement → factor and status", () => {
  assert.equal(factorFromAgreement(0.5), 1);
  assert.equal(factorFromAgreement(0.05), 0);
  assert.equal(factorFromAgreement(-0.5), -1);
  assert.equal(statusOf(1), "holding");
  assert.equal(statusOf(0.4), "weak");
  assert.equal(statusOf(0), "broken");
  assert.equal(statusOf(-0.8), "inverted");
  assert.equal(statusOf(null), "unknown");
});

test("detects dollar/gold holding, then inverted (gold rising WITH the dollar)", () => {
  const n = 600;
  const d = walk(n, 11);
  const noise = walk(n, 17);
  const t = T0 + n * H;
  const dollar = toBars(d);
  const goldInverse = toBars(d.map((x, i) => -x + 0.3 * noise[i]), 2000);
  const goldTogether = toBars(d.map((x, i) => x + 0.3 * noise[i]), 2000);
  const holding = readRelationships({ DOLLAR: dollar, XAUUSD: goldInverse }, t).find((r) => r.id === "dollar_gold")!;
  assert.equal(holding.status, "holding");
  assert.ok(holding.r20d! < -0.8);
  const inverted = readRelationships({ DOLLAR: dollar, XAUUSD: goldTogether }, t).find((r) => r.id === "dollar_gold")!;
  assert.equal(inverted.status, "inverted");
  const unrelated = readRelationships({ DOLLAR: dollar, XAUUSD: toBars(walk(n, 23), 2000) }, t).find((r) => r.id === "dollar_gold")!;
  assert.ok(["broken", "weak"].includes(unrelated.status), unrelated.status);
  assert.equal(readRelationships({}, t)[0].status, "unknown");
});

test("coordinator adapts: rule flips when inverted, drops out when broken", () => {
  const base = { indexScores: {}, macroScore: null, news: null, blackout: null, intermarket: { vix: null, dollar: 0.8, rates: null } };
  assert.ok(symbolView("XAUUSD", base).bias < -0.5); // textbook: dollar up → gold down
  const inverted = symbolView("XAUUSD", { ...base, relationships: { dollar_gold: -1 } });
  assert.ok(inverted.bias > 0.5); // 2022–24 style: gold follows the dollar up
  assert.ok(inverted.drivers.some((d) => d.includes("inverted")));
  const broken = symbolView("XAUUSD", { ...base, relationships: { dollar_gold: 0 } });
  assert.equal(broken.bias, 0);
  assert.equal(broken.confidence, 0);
});

test("hard rules only apply while the relationship holds", () => {
  const im = { vix: null, dollar: 0.9, rates: null };
  assert.ok(intermarketVeto("XAUUSD", "buy", im, { dollar_gold: 1 }));
  assert.ok(intermarketVeto("XAUUSD", "buy", im, null)); // not measured yet → rule stands
  assert.equal(intermarketVeto("XAUUSD", "buy", im, { dollar_gold: 0.2 }), null);
  assert.equal(intermarketVeto("XAUUSD", "buy", im, { dollar_gold: -1 }), null);
});

test("analyst view feeds the blend in proportion to its confidence", () => {
  const base = { indexScores: { NAS100: 0 }, macroScore: null, news: null, blackout: null, intermarket: null };
  const confident = symbolView("NAS100", { ...base, analyst: { NAS100: { bias: -0.8, confidence: 1 } } });
  const unsure = symbolView("NAS100", { ...base, analyst: { NAS100: { bias: -0.8, confidence: 0.2 } } });
  assert.ok(confident.bias < unsure.bias);
  assert.ok(unsure.bias < 0);
});
