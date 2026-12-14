import { test } from "node:test";
import assert from "node:assert/strict";
import { approvalCheck, pnlUsd, proposalTtlMs, splitClosed, walkPosition } from "./paper.js";
import type { MemberRules, VBar } from "./rules.js";

const rules: MemberRules = {
  timeframe: "1H",
  direction: "long",
  entry: [{ kind: "breakout", lookback: 5 }],
  exits: { stop: { kind: "pct", pct: 2 }, takeProfit: { kind: "r", r: 2 } },
};
const H = 3_600_000;
const T0 = Date.UTC(2026, 11, 14, 15, 0);
const bar = (i: number, o: number, h: number, l: number, c: number): VBar => ({ t: T0 + i * H, o, h, l, c });

test("proposals wait one bar, between 15 minutes and 4 hours", () => {
  assert.equal(proposalTtlMs("15m"), 15 * 60_000);
  assert.equal(proposalTtlMs("1H"), H);
  assert.equal(proposalTtlMs("1D"), 4 * H);
});

test("approval: expired, stop already hit, ran away, or filled with the same distances", () => {
  const p = { side: "buy" as const, entry: 100, stop: 98, target: 104, expiresAt: new Date(T0 + H) };
  assert.equal(approvalCheck(p, 100, T0 + 2 * H).ok, false);
  const through = approvalCheck(p, 97.5, T0);
  assert.equal(through.ok, false);
  assert.equal(!through.ok && through.status, "stale");
  assert.equal(approvalCheck(p, 101.5, T0).ok, false); // +0.75R: chasing
  const fill = approvalCheck(p, 100.5, T0);
  assert.deepEqual(fill, { ok: true, fill: 100.5, stop: 98.5, target: 104.5 });
});

test("walk: target hit", () => {
  const pos = { side: "buy" as const, fill: 100, initialStop: 98, target: 104, filledAt: T0 };
  const r = walkPosition(pos, rules, [bar(0, 100, 101, 99.5, 100.8), bar(1, 100.8, 104.2, 100.5, 104)]);
  assert.equal(r.exit?.reason, "target");
  assert.equal(r.exit?.price, 104);
});

test("walk: break-even after 20% to target, then stopped at break-even as a trail", () => {
  const pos = { side: "buy" as const, fill: 100, initialStop: 98, target: 104, filledAt: T0 };
  // Bar 0 reaches +1 (25% of the way to 104): stop moves to at least entry + 0.05R = 100.1.
  const r = walkPosition(pos, rules, [bar(0, 100, 101, 99.8, 100.6), bar(1, 100.6, 100.7, 99.9, 100)]);
  assert.equal(r.exit?.reason, "trail");
  assert.ok(r.exit!.price >= 100.1 - 1e-9);
});

test("walk: stop on the forming bar; time exit; nothing yet", () => {
  const pos = { side: "sell" as const, fill: 100, initialStop: 102, target: null, filledAt: T0 };
  const r = walkPosition(pos, rules, [], bar(0, 100, 102.5, 99.5, 101));
  assert.equal(r.exit?.reason, "stop");
  const timed = walkPosition(pos, { ...rules, exits: { ...rules.exits, timeExitBars: 2 } }, [bar(0, 100, 100.5, 99.6, 100.2), bar(1, 100.2, 100.6, 99.7, 100.1)]);
  assert.equal(timed.exit?.reason, "time");
  assert.equal(walkPosition(pos, rules, [bar(0, 100, 100.5, 99.6, 100.2)]).exit, null);
});

test("pnl and closed/forming split", () => {
  assert.equal(pnlUsd("sell", 100, 98, 10), 20);
  const { closed, forming } = splitClosed([bar(0, 1, 1, 1, 1), bar(1, 1, 1, 1, 1)], "1H", T0 + 1.5 * H);
  assert.equal(closed.length, 1);
  assert.equal(forming?.t, T0 + H);
});
