import { test } from "node:test";
import assert from "node:assert/strict";
import { lucidRules } from "./lucid.js";
import { capRoom, checkEntry, recordPayout, dllToday, holdSafeStop, initialState, marketWindow, maxMicrosNow, mllLevel, parkedTarget, rollDay, status, tradingDateOf, type PropState } from "./guard.js";
import { bestRisk, consistencyCap, consistencyPct, microscalpShare, passOdds, portfolioRisk } from "./quant.js";

const et = (s: string) => new Date(s).getTime(); // ISO with offset

test("Lucid tables: Flex 50K eval and funded, Direct 100K", () => {
  const e = lucidRules("flex", "eval", 50_000);
  assert.equal(e.profitTarget, 3_000);
  assert.equal(e.mll.amount, 2_000);
  assert.equal(e.mll.trailUntil, 52_100);
  assert.equal(e.mll.lockedAt, 50_100);
  assert.equal(e.consistencyPct, 0.4);
  assert.equal(lucidRules("flex", "eval", 50_000, { consistency50: true }).consistencyPct, 0.5);
  const f = lucidRules("flex", "funded", 50_000);
  assert.equal(f.consistencyPct, null);
  assert.equal(f.payout!.minDayProfit, 150);
  const d = lucidRules("direct", "funded", 100_000);
  assert.equal(d.mll.amount, 3_500);
  assert.equal(d.mll.trailUntil, 103_600);
  assert.equal(d.consistencyPct, 0.2);
  assert.equal(d.dll!.fixed, 2_100);
  assert.throws(() => lucidRules("direct", "eval", 50_000));
  assert.equal(lucidRules("daily", "funded", 50_000).mll.type, "intraday");
  assert.equal(lucidRules("daily", "funded", 50_000).newsIsHardBreach, true);
});

test("MLL trails the EOD peak and locks at start + $100", () => {
  const r = lucidRules("pro", "funded", 50_000);
  let s = initialState(r);
  assert.equal(mllLevel(r, s).level, 48_000);
  s = { ...s, peakEodBalance: 51_000 };
  assert.equal(mllLevel(r, s).level, 49_000);
  s = { ...s, peakEodBalance: 52_100 };
  assert.deepEqual(mllLevel(r, s), { level: 50_100, locked: true });
  s = { ...s, peakEodBalance: 55_000 };
  assert.equal(mllLevel(r, s).level, 50_100);
});

test("Pro funded DLL scales to 60% of peak EOD profit above the trail", () => {
  const r = lucidRules("pro", "funded", 50_000);
  assert.equal(dllToday(r, initialState(r)), 1_200);
  assert.equal(dllToday(r, { ...initialState(r), peakEodBalance: 54_000 }), 2_400);
});

test("Flex funded scaling plan sets max micros from closed profit", () => {
  const r = lucidRules("flex", "funded", 50_000);
  assert.equal(maxMicrosNow(r, initialState(r)), 20);
  assert.equal(maxMicrosNow(r, { ...initialState(r), dayStartBalance: 51_500 }), 30);
  assert.equal(maxMicrosNow(r, { ...initialState(r), dayStartBalance: 52_500 }), 40);
});

test("Lucid trading day and flat-by windows (ET, DST-aware)", () => {
  // Wed 2026-12-09 19:00 ET belongs to Thursday's session.
  assert.equal(tradingDateOf(et("2026-12-09T19:00:00-05:00")), "2026-12-10");
  assert.equal(tradingDateOf(et("2026-12-11T19:00:00-05:00")), "2026-12-14"); // Fri evening → Mon
  assert.equal(marketWindow(et("2026-12-10T10:00:00-05:00")).window, "open");
  assert.equal(marketWindow(et("2026-12-10T16:05:00-05:00")).window, "no_new_entries");
  assert.equal(marketWindow(et("2026-12-10T16:41:00-05:00")).window, "flatten");
  assert.equal(marketWindow(et("2026-12-10T17:00:00-05:00")).window, "closed");
  assert.equal(marketWindow(et("2026-12-12T12:00:00-05:00")).window, "closed"); // Saturday
  assert.equal(marketWindow(et("2026-12-24T13:10:00-05:00")).window, "flatten"); // early close
  assert.equal(marketWindow(et("2026-07-08T16:42:00-04:00")).window, "flatten"); // summer (EDT)
});

test("consistency cap: c·goal, or c·banked/(1−c) once past it", () => {
  assert.equal(consistencyCap(0.4, 3_000, 0), 1_200);
  assert.equal(consistencyCap(0.2, 3_000, 4_000), 1_000);
  assert.equal(consistencyCap(null, 3_000, 0), null);
  assert.equal(consistencyPct([500, 1_000, -200]), 1_000 / 1_300);
});

test("correlated exposure: ES+NQ same way ≈ one bigger trade; opposite nets out", () => {
  const long2 = portfolioRisk([{ market: "sp500", dir: 1, riskUsd: 200 }, { market: "nasdaq", dir: 1, riskUsd: 200 }]);
  assert.ok(long2 > 390 && long2 < 400, String(long2));
  const hedge = portfolioRisk([{ market: "sp500", dir: 1, riskUsd: 200 }, { market: "nasdaq", dir: -1, riskUsd: 200 }]);
  assert.ok(hedge < 85, String(hedge)); // sqrt(2·200²·(1−0.92)) = 80
});

const at10 = et("2026-12-10T10:00:00-05:00");
function liveState(r: ReturnType<typeof lucidRules>, over: Partial<PropState> = {}): PropState {
  const s = rollDay(initialState(r), at10, r.startBalance).state;
  return { ...s, ...over };
}
const cand = (o: Partial<Parameters<typeof checkEntry>[3]> = {}) => ({ market: "nasdaq", dir: 1 as const, riskUsd: 150, micros: 3, nowMs: at10, ...o });
const ctx = (o: Partial<Parameters<typeof checkEntry>[4]> = {}) => ({ open: [], desk: [], newsAt: null, maxEntriesPerDay: 4, ...o });

test("entry: ok on a fresh account; blocks hedges, spacing, caps, budget", () => {
  const r = lucidRules("flex", "eval", 50_000);
  const s = liveState(r);
  const st = status(r, s, { balance: 50_000, equity: 50_000, nowMs: at10 });
  assert.deepEqual(checkEntry(r, s, st, cand(), ctx()), { ok: true });
  // Hedge against another account's short S&P.
  const h = checkEntry(r, s, st, cand(), ctx({ desk: [{ market: "sp500", dir: -1, who: "Lucid #2" }] }));
  assert.equal(h.ok, false);
  // Spacing.
  const sp = checkEntry(r, { ...s, entries: [at10 - 3 * 60_000] }, st, cand(), ctx());
  assert.equal(sp.ok, false);
  // Consistency cap: 40% of $3,000 = $1,200; stop at 85% = $1,020.
  const capSt = status(r, s, { balance: 51_050, equity: 51_050, nowMs: at10 });
  const cap = checkEntry(r, s, capSt, cand(), ctx());
  assert.equal(cap.ok, false);
  assert.match((cap as { reason: string }).reason, /consistency/);
  // Risk budget: down $1,500 of a $2,000 MLL leaves $200 after the $300 cushion.
  const low = status(r, s, { balance: 48_500, equity: 48_500, nowMs: at10 });
  assert.equal(low.lossBudget, 200);
  assert.equal(checkEntry(r, s, low, cand({ riskUsd: 250 }), ctx()).ok, false);
  // Contracts.
  assert.equal(checkEntry(r, s, st, cand({ micros: 41 }), ctx()).ok, false);
  // News.
  assert.equal(checkEntry(r, s, st, cand(), ctx({ newsAt: at10 + 5 * 60_000 })).ok, false);
});

test("stop for the day at 80% of the DLL", () => {
  const r = lucidRules("pro", "eval", 50_000); // DLL $1,200
  const s = liveState(r);
  const st = status(r, s, { balance: 49_040, equity: 49_040, nowMs: at10 });
  assert.equal(st.lossBudget, 0);
  assert.ok(st.stopForDay);
  assert.ok(capRoom(st)! > 0);
});

test("eval passes only with target, consistency and minimum days", () => {
  const r = lucidRules("flex", "eval", 50_000);
  const days = [{ date: "a", pnl: 1_000 }, { date: "b", pnl: 1_000 }];
  const s = liveState(r, { days, dayStartBalance: 52_000 });
  assert.equal(status(r, s, { balance: 53_100, equity: 53_100, nowMs: at10 }).goalReached, true);
  // One $3,100 day: consistency 100%.
  const s2 = liveState(r, { days: [], dayStartBalance: 50_000 });
  assert.equal(status(r, s2, { balance: 53_100, equity: 53_100, nowMs: at10 }).goalReached, false);
});

test("hold rule: parked target is far; stop never into profit during the hold", () => {
  assert.equal(parkedTarget("buy", 100, 2, 106), 118);
  assert.equal(holdSafeStop("buy", 100, 101), 100);
  assert.equal(holdSafeStop("sell", 100, 98), 100);
  assert.equal(microscalpShare([{ sec: 3, pnl: 100 }, { sec: 200, pnl: 300 }, { sec: 2, pnl: -50 }]), 0.25);
});

test("pass odds: an edge passes more than a coin flip; risk search respects the bust ceiling", () => {
  const r = lucidRules("flex", "eval", 50_000);
  const edge = Array.from({ length: 100 }, (_, i) => (i % 5 < 2 ? 2.8 : -1)); // 40% × 3R
  const flat = Array.from({ length: 100 }, (_, i) => (i % 2 ? 1 : -1));
  const base = { tradesPerDay: 2, rules: r, start: { profit: 0, peakEodProfit: 0, days: [] }, goal: 3_000, maxTradesPerDay: 4, dayLossStop: 600, dayProfitStop: 1_000, days: 40, paths: 600 };
  const a = passOdds({ ...base, rs: edge, riskUsd: 200 });
  const b = passOdds({ ...base, rs: flat, riskUsd: 200 });
  assert.ok(a.pass > b.pass, `${a.pass} vs ${b.pass}`);
  assert.ok(a.pass + a.bust + a.open > 0.999);
  const best = bestRisk({ ...base, rs: edge }, 50);
  assert.ok(best && best.odds.bust <= 0.2);
});

test("prop replay: fixed 1:3 target, no profit on the fill bar", async () => {
  const { simulateLane, playbookByKey } = await import("../pipeline.js");
  const pb = playbookByKey("ema_15m")!;
  const t0 = 1_700_000_000_000;
  // Signal on bar 1; fill at bar 2's open (100). Bar 2 spikes to 103.2 (past the 1:3 target at 103) but can't take it; bar 3 does.
  const bars = [
    { t: t0, o: 100, h: 100.5, l: 99.5, c: 100 },
    { t: t0 + 900_000, o: 100, h: 100.5, l: 99.5, c: 100 },
    { t: t0 + 1_800_000, o: 100, h: 103.2, l: 99.6, c: 102.2 },
    { t: t0 + 2_700_000, o: 102.2, h: 103.5, l: 102.5, c: 103.4 },
    { t: t0 + 3_600_000, o: 103.4, h: 103.6, l: 103, c: 103.2 },
  ];
  const evaluator = { warmup: 1, window: 2, evaluate: (b: typeof bars) => (b.length >= 2 && b.at(-1)!.t === t0 + 900_000 ? { side: "buy" as const, barTime: t0 + 900_000, stopDistance: 1, targetDistance: 10, referencePrice: 100, reason: "test" } : null) };
  const fixed = await simulateLane(bars, pb, { spread: 0, evaluator: evaluator as any, fixedRR: 3, noTargetOnFillBar: true });
  assert.equal(fixed.length, 1);
  assert.equal(fixed[0]!.outcome, "target");
  assert.equal(fixed[0]!.r, 3);
  assert.equal(fixed[0]!.bars, 2); // filled on bar 2, target on bar 3, not on the fill bar
  // Without the prop options the structural 10-point target is used.
  const plain = await simulateLane(bars, pb, { spread: 0, evaluator: evaluator as any });
  assert.notEqual(plain[0]?.r, 3);
});

test("payout: withdrawal isn't a trading loss; MLL locks; intraday gets a bigger cushion", () => {
  const r = lucidRules("pro", "funded", 50_000);
  const s = liveState(r, { dayStartBalance: 54_100, peakEodBalance: 54_100, cycleStartBalance: 50_000 });
  const next = recordPayout(s, 2_000);
  assert.equal(next.dayStartBalance, 52_100);
  assert.equal(next.cycleStartBalance, 52_100);
  assert.equal(next.mllLocked, true);
  // After Lucid deducts it: flat day, MLL at the lock.
  const st = status(r, next, { balance: 52_100, equity: 52_100, nowMs: at10 });
  assert.equal(st.dayPnl, 0);
  assert.equal(st.mll, 50_100);
  assert.equal(st.profit, 0);
  const d = lucidRules("daily", "funded", 50_000);
  assert.equal(status(d, liveState(d), { balance: 50_000, equity: 50_000, nowMs: at10 }).lossBudget, 1_500); // 2,000 − 25%
});

test("break-even: stop to entry once 20% of the way to target (1:3 → +0.6R)", async () => {
  const { breakEvenStop, orderPreview } = await import("./guard.js");
  // Long 100, 1R = 2, target 106 (1:3): 20% = 1.2 points.
  assert.equal(breakEvenStop("buy", 100, 6, 101.1, 98), null);
  assert.equal(breakEvenStop("buy", 100, 6, 101.2, 98), 100);
  assert.equal(breakEvenStop("buy", 100, 6, 101.5, 98, 0.25), 100.25);
  assert.equal(breakEvenStop("buy", 100, 6, 103, 100.5), null); // already above
  assert.equal(breakEvenStop("sell", 100, 6, 98.8, 102), 100);
  const msg = orderPreview({ side: "buy", qty: 3, contract: "MNQZ6", entry: 100, stop: 98, strategyStop: 98, target: 106, rr: 3, holdSec: 120, riskUsd: 12 });
  for (const part of ["entry ~100", "stop 98", "trail:", "break-even once price reaches 101.2", "target 106 (1:3)"]) assert.ok(msg.includes(part), part);
});

test("Tradovate fills → real entry, exit and hold time", async () => {
  const { parseFills, roundTrip } = await import("../tradovate.js");
  const rows = [
    { contractId: 7, orderId: 1, action: "Buy", qty: 2, price: 100, timestamp: "2026-12-10T15:00:00.000Z" },
    { contractId: 7, orderId: 1, action: "Buy", qty: 1, price: 103, timestamp: "2026-12-10T15:00:00.500Z" },
    { contractId: 7, orderId: 2, action: "Sell", qty: 3, price: 106, timestamp: "2026-12-10T15:03:00.000Z" },
    { contractId: 9, orderId: 3, action: "Sell", qty: 1, price: 50, timestamp: "2026-12-10T15:01:00.000Z" },
    { contractId: 7, orderId: 99, action: "Sell", qty: 1, price: 1, timestamp: "2026-12-10T15:02:00.000Z" },
  ];
  const fills = parseFills(rows, 7, Date.parse("2026-12-10T14:00:00Z"), new Set([1, 2]));
  assert.equal(fills.length, 3);
  const rt = roundTrip(fills, "buy")!;
  assert.equal(rt.entry, 101);
  assert.equal(rt.exit, 106);
  assert.equal((rt.closedAt - rt.openedAt) / 1000, 180);
  assert.equal(roundTrip(fills.slice(0, 2), "buy"), null);
});

test("replay applies break-even: a 1:3 trade that reaches +0.6R can't then lose 1R", async () => {
  const { simulateLane, playbookByKey } = await import("../pipeline.js");
  const pb = playbookByKey("ema_15m")!;
  const t0 = 1_700_000_000_000;
  const bars = [
    { t: t0, o: 100, h: 100.5, l: 99.5, c: 100 },
    { t: t0 + 900_000, o: 100, h: 100.5, l: 99.5, c: 100 },
    { t: t0 + 1_800_000, o: 100, h: 100.7, l: 99.8, c: 100.6 }, // +0.7R best (20% of 3R = 0.6R)
    { t: t0 + 2_700_000, o: 100.6, h: 100.6, l: 98.5, c: 98.7 }, // would hit the −1R stop
    { t: t0 + 3_600_000, o: 98.7, h: 99, l: 98.5, c: 98.8 },
  ];
  const evaluator = { warmup: 1, window: 2, evaluate: (b: typeof bars) => (b.at(-1)!.t === t0 + 900_000 ? { side: "buy" as const, barTime: t0 + 900_000, stopDistance: 1, targetDistance: null, referencePrice: 100, reason: "t" } : null) };
  const withBe = await simulateLane(bars, pb, { spread: 0, evaluator: evaluator as any, fixedRR: 3, breakEvenAt: 0.2 });
  const without = await simulateLane(bars, pb, { spread: 0, evaluator: evaluator as any, fixedRR: 3 });
  assert.equal(withBe[0]!.r, 0);
  assert.ok(without[0]!.r < 0);
});
