import { test } from "node:test";
import assert from "node:assert/strict";
import { assessReadiness, horizonForDte, STANDARDS } from "./liveReadiness.js";

// n trades over consecutive weekdays from 2026-09-01; every `loseEvery`-th loses 1R, the rest win winR.
function record(n: number, winR: number, loseEvery: number, start = "2026-09-01") {
  const out: Array<{ date: string; pnlUsd: number; r: number }> = [];
  const d = new Date(`${start}T12:00:00Z`);
  for (let i = 0; i < n; i++) {
    while (d.getUTCDay() === 0 || d.getUTCDay() === 6) d.setUTCDate(d.getUTCDate() + 1);
    const lose = i % loseEvery === 0;
    out.push({ date: d.toISOString().slice(0, 10), r: lose ? -1 : winR, pnlUsd: lose ? -50 : winR * 50 });
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

test("standards are realistic: positive edge and steady weeks, not a perfect record", () => {
  // 0DTE: wins two days in three at +1.6R a win; well inside the standards.
  const r = assessReadiness("0dte", record(45, 1.6, 3), { attempted: 50, filled: 45 });
  assert.equal(r.ready, true, r.summary);
  assert.match(r.summary, /unlocked/);
  for (const h of ["0dte", "day", "swing"] as const) assert.ok(STANDARDS[h].minExpectancyR > 0 && STANDARDS[h].minProfitFactor > 1);
});

test("locked: too few trades, no edge, poor fills, or a recent slump", () => {
  assert.equal(assessReadiness("0dte", record(20, 1.4, 2), { attempted: 20, filled: 20 }).ready, false);
  const noEdge = assessReadiness("day", record(40, 1, 2), { attempted: 40, filled: 40 });
  assert.equal(noEdge.ready, false);
  assert.match(noEdge.summary, /average per trade/);
  const fills = assessReadiness("0dte", record(45, 1.6, 3), { attempted: 80, filled: 45 });
  assert.equal(fills.ready, false);
  assert.ok(fills.checks.find((c) => c.key === "minFillRate" && !c.ok));
  // Good for 30 trades, then 20 straight losses.
  const slump = [...record(30, 1.4, 3), ...record(20, 0, 1, "2026-11-02")];
  assert.equal(assessReadiness("0dte", slump, { attempted: 50, filled: 50 }).checks.find((c) => c.key === "recentTrades")!.ok, false);
  assert.equal(assessReadiness("swing", [], { attempted: 0, filled: 0 }).progress, 0);
});

test("one lucky day can't unlock it", () => {
  const t = [...record(39, -0.05, 1000).map((x) => ({ ...x, r: -0.05, pnlUsd: -2.5 })), { date: "2026-10-28", r: 20, pnlUsd: 1000 }];
  const r = assessReadiness("0dte", t, { attempted: 40, filled: 40 });
  assert.equal(r.checks.find((c) => c.key === "maxBestDayShare")!.ok, false);
  assert.equal(r.ready, false);
});

test("live contracts map to horizons", () => {
  assert.equal(horizonForDte(0), "0dte");
  assert.equal(horizonForDte(3, true), "0dte");
  assert.equal(horizonForDte(5), "day");
  assert.equal(horizonForDte(30), "swing");
});

test("a week of record is enough: 5 trading days, not weeks", () => {
  assert.equal(STANDARDS["0dte"].minDays, 5);
  // 20 trades over one week (4 a day), 3 of 4 winning at +1R, a losing day in the middle.
  const t = ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-07"].flatMap((date, d) =>
    [0, 1, 2, 3].map((k) => (d === 2 ? { date, r: k === 0 ? 0.5 : -1, pnlUsd: k === 0 ? 25 : -50 } : { date, r: k === 3 ? -1 : 1, pnlUsd: k === 3 ? -50 : 50 })),
  );
  const r = assessReadiness("0dte", t, { attempted: 20, filled: 20 });
  assert.equal(r.checks.find((c) => c.key === "minDays")!.ok, true);
  assert.equal(r.ready, true, r.summary);
});

test("the record counts paper lanes, but live needs a proven lane", () => {
  const days = ["2026-12-01", "2026-12-02", "2026-12-03", "2026-12-04", "2026-12-07"];
  const trades = Array.from({ length: 25 }, (_, i) => ({ date: days[i % 5]!, pnlUsd: i % 3 === 0 ? -40 : 60, r: i % 3 === 0 ? -1 : 1.5 }));
  const noProven = assessReadiness("0dte", trades, { attempted: 25, filled: 25 }, undefined, { paper: 3, proven: 0 });
  assert.equal(noProven.ready, false);
  assert.equal(noProven.checks.length, 10);
  assert.equal(noProven.checks.find((c) => c.key === "provenLanes")!.ok, false);
  assert.equal(noProven.checks.filter((c) => c.key !== "provenLanes").every((c) => c.ok), true); // the record itself is there
  const proven = assessReadiness("0dte", trades, { attempted: 25, filled: 25 }, undefined, { paper: 2, proven: 1 });
  assert.equal(proven.ready, true);
  assert.deepEqual(proven.lanes, { paper: 2, proven: 1 });
});
