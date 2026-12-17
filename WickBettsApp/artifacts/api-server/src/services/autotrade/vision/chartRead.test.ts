import { test } from "node:test";
import assert from "node:assert/strict";
import { _setRead, parseRead, readInputFor } from "./chartReadCore.js";
import { edgeScore } from "../setupScore.js";

const ctx = { symbol: "NAS100", source: "agent" as const, at: Date.now(), lastClose: 26400, atr: 60 };

test("chart read: a clean long is kept with its levels and R:R", () => {
  const r = parseRead({ bias: "long", confidence: 0.78, timeframe: "1H", entry: 26380, stop: 26300, target: 26560, why: ["liquidity grab under the week VAL", "higher lows"], invalidation: "close under 26300" }, ctx)!;
  assert.equal(r.bias, "long");
  assert.equal(r.entry, 26380);
  assert.equal(r.rr, 2.25);
  assert.equal(r.checked, true);
  assert.equal(r.note, null);
});

test("chart read: wrong-side stop, a far entry, or under 1:1 drop the levels, keep the bias", () => {
  assert.equal(parseRead({ bias: "long", confidence: 0.7, entry: 26380, stop: 26450, target: 26600 }, ctx)!.entry, null);
  const far = parseRead({ bias: "short", confidence: 0.7, entry: 27000, stop: 27100, target: 26800 }, ctx)!;
  assert.equal(far.entry, null);
  assert.equal(far.bias, "short");
  assert.match(far.note!, /ATR from the last close/);
  assert.equal(parseRead({ bias: "long", confidence: 0.7, entry: 26380, stop: 26300, target: 26420 }, ctx)!.entry, null);
  assert.equal(parseRead({ bias: "sideways", confidence: 2 }, ctx)!.bias, "neutral");
  assert.equal(parseRead({ bias: "sideways", confidence: 2 }, ctx)!.confidence, 1);
  assert.equal(parseRead("nope", ctx), null);
});

test("chart read in the trade decision: an edge part, and 80%+ against blocks", () => {
  const now = Date.now();
  _setRead(parseRead({ bias: "short", confidence: 0.85, entry: 26420, stop: 26500, target: 26250 }, { ...ctx, at: now })!);
  const long = readInputFor("NAS100", "buy", now);
  assert.equal(long.part, -0.85);
  assert.ok(long.against);
  const short = readInputFor("NAS100", "sell", now);
  assert.equal(short.part, 0.85);
  assert.equal(short.against, null);
  // Stale after 3 hours.
  assert.equal(readInputFor("NAS100", "buy", now + 4 * 3_600_000).part, null);
  // The edge moves with the read.
  const bars = Array.from({ length: 120 }, (_, i) => ({ t: i * 300_000, o: 100 + i * 0.1, h: 100.3 + i * 0.1, l: 99.8 + i * 0.1, c: 100.1 + i * 0.1, v: 100 }));
  const withIt = edgeScore(bars, "sell", { aiRead: 0.85 }).e;
  const without = edgeScore(bars, "sell").e;
  assert.ok(withIt > without);
});
