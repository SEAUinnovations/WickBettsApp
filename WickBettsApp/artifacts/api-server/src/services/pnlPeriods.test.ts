import { test } from "node:test";
import assert from "node:assert/strict";
import { periodStarts, rollUp } from "./pnlPeriods.js";

const TZ = "America/Chicago";
// Wednesday 2026-12-09 10:00 Chicago = 16:00 UTC.
const NOW = new Date("2026-12-09T16:00:00Z");

test("period starts in the user's time zone, weeks from Monday", () => {
  const s = periodStarts(NOW, TZ);
  assert.equal(s.day.toISOString(), "2026-12-09T06:00:00.000Z");
  assert.equal(s.week.toISOString(), "2026-12-07T06:00:00.000Z");
  assert.equal(s.month.toISOString(), "2026-12-01T06:00:00.000Z");
  assert.equal(s.year.toISOString(), "2026-01-01T06:00:00.000Z");
});

test("rolls up every bot by period, demo and live apart", () => {
  const r = rollUp(
    [
      { closedAt: new Date("2026-12-09T15:00:00Z"), pnlUsd: 50, bot: "genesisfx", live: false },
      { closedAt: new Date("2026-12-08T15:00:00Z"), pnlUsd: -20, bot: "pumpfun", live: false },
      { closedAt: new Date("2026-11-20T15:00:00Z"), pnlUsd: 100, bot: "tradovate", live: true },
      { closedAt: new Date("2025-06-01T15:00:00Z"), pnlUsd: -5, bot: "genesisfx", live: false },
      { closedAt: new Date("2026-12-09T15:30:00Z"), pnlUsd: null, bot: "genesisfx", live: false },
    ],
    NOW,
    TZ,
  );
  assert.equal(r.day.demo.pnlUsd, 50);
  assert.equal(r.week.demo.pnlUsd, 30);
  assert.equal(r.week.demo.byBot.pumpfun, -20);
  assert.equal(r.month.live.pnlUsd, 0);
  assert.equal(r.year.live.pnlUsd, 100);
  assert.equal(r.all.demo.pnlUsd, 25);
  assert.equal(r.all.demo.trades, 3);
  assert.equal(r.all.demo.wins, 1);
});
