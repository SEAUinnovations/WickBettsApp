import { test } from "node:test";
import assert from "node:assert/strict";
import { confluenceGate, confluenceStats, PROOF, sessionTag, smaSeriesFrom, smaTag, volumeTags, type Tags } from "./confluence.js";
import type { Bar } from "./strategy.js";

const T = (r: number, tags: Tags) => ({ r, tags });

test("a confluence that separates winners from losers is proven", () => {
  const trades = [
    ...Array.from({ length: 20 }, (_, i) => T(i % 2 ? 2 : -1, { volume: true, sma: true })), // +0.5R avg
    ...Array.from({ length: 10 }, (_, i) => T(i % 4 ? -1 : 2, { volume: false, sma: true })), // −0.1R
  ];
  const s = confluenceStats(trades);
  assert.equal(s.volume!.with.n, 20);
  assert.equal(s.volume!.against.n, 10);
  assert.ok(s.volume!.edgeR >= PROOF.minEdgeR);
  assert.equal(s.volume!.proven, true);
  // SMA agreed on everything: nothing to compare against, so not proven.
  assert.equal(s.sma!.proven, false);
});

test("too few trades, or no edge: not proven", () => {
  const few = confluenceStats([T(2, { flow: true }), T(-1, { flow: false })]);
  assert.equal(few.flow!.proven, false);
  const flat = confluenceStats([
    ...Array.from({ length: 20 }, (_, i) => T(i % 2 ? 1 : -1, { rvol: true })),
    ...Array.from({ length: 20 }, (_, i) => T(i % 2 ? 1 : -1, { rvol: false })),
  ]);
  assert.equal(flat.rvol!.proven, false);
});

test("live gate: only proven confluences block; unproven are informational", () => {
  const stats = confluenceStats([
    ...Array.from({ length: 20 }, (_, i) => T(i % 2 ? 2 : -1, { volume: true, sma: true })),
    ...Array.from({ length: 10 }, () => T(-1, { volume: false, sma: false })),
    ...Array.from({ length: 10 }, (_, i) => T(i % 2 ? 2 : -1, { sma: false })),
  ]);
  assert.equal(stats.volume!.proven, true);
  const blocked = confluenceGate(stats, { volume: false, sma: true });
  assert.equal(blocked.ok, false);
  assert.match((blocked as { reason: string }).reason, /Volume overall is against/);
  assert.equal(confluenceGate(stats, { volume: true }).ok, true);
  // No volume read live: nothing to hold against the trade.
  assert.equal(confluenceGate(stats, { volume: null }).ok, true);
  // No study yet: nothing blocks.
  const none = confluenceGate(undefined, { volume: false, sma: false });
  assert.equal(none.ok, true);
  assert.match((none as { note: string }).note, /none block/);
});

test("tags: volume family, SMA stack, session", () => {
  const bars: Array<Bar & { v: number }> = [];
  for (let i = 0; i < 400; i++) {
    const o = 100 + i * 0.1;
    bars.push({ t: Date.UTC(2026, 0, 5) + i * 3_600_000, o, h: o + 0.3, l: o - 0.1, c: o + 0.2, v: i === 399 ? 5000 : 1000 });
  }
  const vt = volumeTags(bars, "buy");
  assert.equal(vt.volume, true);
  assert.equal(vt.rvol, true);
  const series = smaSeriesFrom(bars, 3_600_000);
  const at = bars[399]!.t + 3_600_000;
  assert.equal(smaTag(series, at, "buy"), true);
  assert.equal(smaTag(series, at, "sell"), false);
  assert.equal(smaTag(series, bars[5]!.t, "buy"), null, "warming up: no tag");
  // 10:00 New York on a Monday is in the NY session, 05:00 NY in London; 18:00 NY (23:00 UTC) is in no session.
  assert.equal(sessionTag(Date.UTC(2026, 0, 5, 15, 0)), true);
  assert.equal(sessionTag(Date.UTC(2026, 0, 5, 10, 0)), true);
  assert.equal(sessionTag(Date.UTC(2026, 0, 5, 23, 0)), false);
});
