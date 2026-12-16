import { test } from "node:test";
import assert from "node:assert/strict";
import { laneEvidence, matchPlaybooks, readSetup, sessionOf, summarizeSetups, type HandTrade } from "./manualSetup.js";
import type { Bar } from "./strategy.js";

const M5 = 300_000;

/** ~3 days of a steady 5m uptrend ending at `end`, then a dip back to the 20 EMA. */
function uptrendPullback(end: number): Bar[] {
  const n = 900;
  const bars: Bar[] = [];
  let p = 100;
  for (let k = 0; k < n - 4; k++) {
    const o = p;
    p += 0.05 + (k % 7 === 0 ? -0.12 : 0);
    bars.push({ t: end - (n - 1 - k) * M5, o, h: Math.max(o, p) + 0.08, l: Math.min(o, p) - 0.08, c: p });
  }
  for (let k = 0; k < 4; k++) {
    const o = p;
    p -= 0.2;
    bars.push({ t: end - (3 - k) * M5, o, h: Math.max(o, p) + 0.08, l: Math.min(o, p) - 0.08, c: p });
  }
  return bars;
}

test("sessions (UTC)", () => {
  assert.equal(sessionOf(Date.parse("2026-12-10T03:00:00Z")), "asia");
  assert.equal(sessionOf(Date.parse("2026-12-10T08:00:00Z")), "london");
  assert.equal(sessionOf(Date.parse("2026-12-10T14:00:00Z")), "new york");
  assert.equal(sessionOf(Date.parse("2026-12-10T20:00:00Z")), "late");
});

test("a long bought on a dip in an uptrend reads as a with-trend pullback", () => {
  const s = readSetup(uptrendPullback(Date.parse("2026-12-10T09:00:00Z")), "buy", "XAUUSD");
  assert.ok(s);
  assert.equal(s!.withTrend, true);
  assert.equal(s!.location, "pullback");
  assert.equal(s!.session, "london");
  assert.match(s!.signature, /^with-trend pullback/);
});

test("a short into the same uptrend reads as counter-trend", () => {
  const s = readSetup(uptrendPullback(Date.parse("2026-12-10T09:00:00Z")), "sell", "XAUUSD");
  assert.equal(s!.withTrend, false);
  assert.match(s!.signature, /^counter-trend/);
});

test("too little history: no read", () => {
  assert.equal(readSetup(uptrendPullback(Date.now()).slice(-50), "buy", "XAUUSD"), null);
});

test("setups ranked by frequency, with results and lane evidence in the lane's R", () => {
  const base = readSetup(uptrendPullback(Date.parse("2026-12-10T09:00:00Z")), "buy", "XAUUSD")!;
  const mk = (pnl: number, exit: number, sig = base.signature): HandTrade => ({
    symbol: "XAUUSD", side: "buy", entry: 100, exit, openedAt: 1, closedAt: 2, pnl,
    setup: { ...base, signature: sig, atr: 2, playbooks: [{ key: "candles_5m", stopDistance: 4 }] },
  });
  const trades = [mk(10, 104), mk(-5, 98), mk(8, 103), mk(3, 101, "counter-trend range, asia")];
  const s = summarizeSetups(trades);
  assert.equal(s[0]!.signature, base.signature);
  assert.equal(s[0]!.count, 3);
  assert.equal(s[0]!.wins, 2);
  assert.ok(Math.abs(s[0]!.avgAtr - (2 - 1 + 1.5) / 3) < 1e-3);
  const ev = laneEvidence(trades).get("candles_5m|XAUUSD")!;
  assert.equal(ev.length, 4);
  assert.equal(ev[0]!.r, 1); // +4 on a 4.0 stop
});

test("hand entries match 5m, 15m and 1H lane signals shortly before them, only from closed bars", () => {
  const bars = uptrendPullback(Date.parse("2026-12-10T09:00:00Z"));
  const m = matchPlaybooks(bars, "buy", "XAUUSD");
  // Every match is a real lane key with a usable stop, and never an mtf_pattern lane.
  for (const p of m) {
    assert.ok(p.stopDistance > 0);
    assert.doesNotMatch(p.key, /^pattern_/);
  }
  // Keys are unique (a lane counts once per trade).
  assert.equal(new Set(m.map((p) => p.key)).size, m.length);
  // No history: no matches, no throw.
  assert.deepEqual(matchPlaybooks([], "buy", "XAUUSD"), []);
});
