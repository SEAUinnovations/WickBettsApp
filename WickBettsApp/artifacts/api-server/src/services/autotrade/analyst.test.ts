import { test } from "node:test";
import assert from "node:assert/strict";
import { analystDue, analystViewsAt, buildDossier, parseAnalystReport } from "./analyst.js";
import type { Bar } from "./strategy.js";

const H = 3_600_000;
const NOW = Date.UTC(2026, 11, 9, 15, 30); // Wednesday

function hourly(n: number, start: number, step: number): Bar[] {
  return Array.from({ length: n }, (_, i) => {
    const c = start + i * step + Math.sin(i / 3) * step * 4;
    return { t: NOW - (n - i + 1) * H, o: c, h: c + Math.abs(step) * 2, l: c - Math.abs(step) * 2, c };
  });
}

test("dossier summarizes price action from hourly bars", () => {
  const d = buildDossier("XAUUSD", hourly(300, 2500, 0.5), NOW)!;
  assert.equal(d.symbol, "XAUUSD");
  assert.ok(d.change24hPct! > 0);
  assert.ok(d.vsEma200Pct! > 0);
  assert.ok(d.rsi14h! >= 0 && d.rsi14h! <= 100);
  assert.ok(d.atrPct! > 0);
  assert.ok(Array.isArray(d.support) && Array.isArray(d.resistance));
  assert.equal(buildDossier("XAUUSD", hourly(30, 2500, 0.5), NOW), null);
});

test("analyst report is validated and clamped", () => {
  const raw = {
    regime: "Risk-on trend",
    summary: "Stocks grinding higher.",
    relationships: "Dollar/gold inverted this week.",
    risks: ["CPI tomorrow", 5],
    symbols: {
      NAS100: { bias: 2, confidence: 0.8, rationale: "Above EMAs", keyLevels: "21,000" },
      US30: { bias: 0.3, confidence: 1.5 },
      SPX500: { bias: 0.4, confidence: 0.6 },
      XAUUSD: { bias: "up", confidence: 0.6 },
      EURUSD: { bias: 0.5, confidence: 0.5 },
    },
  };
  const r = parseAnalystReport(raw, "daily", NOW, "gpt-4o")!;
  assert.equal(r.symbols.NAS100!.bias, 1);
  assert.equal(r.symbols.US30!.confidence, 1);
  assert.equal(r.symbols.XAUUSD, undefined);
  assert.equal((r.symbols as any).EURUSD, undefined);
  assert.deepEqual(r.risks, ["CPI tomorrow"]);
  assert.equal(parseAnalystReport({ symbols: { NAS100: { bias: 1, confidence: 1 } } }, "daily", NOW, "m"), null);
});

test("analyst views expire", () => {
  const r = parseAnalystReport(
    { symbols: { NAS100: { bias: 0.5, confidence: 0.5 }, US30: { bias: 0.5, confidence: 0.5 }, SPX500: { bias: 0.5, confidence: 0.5 } } },
    "intraday",
    NOW,
    "m",
  );
  assert.ok(analystViewsAt(r, NOW + 2 * H, 3 * H)?.NAS100);
  assert.equal(analystViewsAt(r, NOW + 4 * H, 3 * H), null);
});

test("schedule: daily brief from 11:00 UTC on weekdays, then hourly updates until 21:00", () => {
  const at = (iso: string) => new Date(iso);
  assert.equal(analystDue(at("2026-12-09T10:30:00Z"), null, null), null);
  assert.equal(analystDue(at("2026-12-09T11:05:00Z"), null, null), "daily");
  const daily = Date.parse("2026-12-09T11:05:00Z");
  assert.equal(analystDue(at("2026-12-09T11:30:00Z"), daily, null), "intraday");
  assert.equal(analystDue(at("2026-12-09T12:00:00Z"), daily, Date.parse("2026-12-09T11:30:00Z")), null);
  assert.equal(analystDue(at("2026-12-09T12:30:00Z"), daily, Date.parse("2026-12-09T11:30:00Z")), "intraday");
  assert.equal(analystDue(at("2026-12-09T21:30:00Z"), daily, Date.parse("2026-12-09T20:00:00Z")), null);
  assert.equal(analystDue(at("2026-12-12T12:00:00Z"), null, null), null); // Saturday
});

import { analystSlotDue } from "./analyst.js";

test("analyst reports at New York open, end of day and Asia open (New York time)", () => {
  const none = () => false;
  assert.equal(analystSlotDue(new Date("2026-12-07T13:30:00Z"), none), "ny_open"); // Mon 08:30 NY
  assert.equal(analystSlotDue(new Date("2026-12-07T16:00:00Z"), none), null); // 11:00
  assert.equal(analystSlotDue(new Date("2026-12-07T22:10:00Z"), none), "eod"); // 17:10
  assert.equal(analystSlotDue(new Date("2026-12-08T00:30:00Z"), none), "asia_open"); // 19:30
  assert.equal(analystSlotDue(new Date("2026-12-13T00:30:00Z"), none), null); // Sat 19:30: no Asia open
  assert.equal(analystSlotDue(new Date("2026-12-14T00:30:00Z"), none), "asia_open"); // Sun 19:30
  assert.equal(analystSlotDue(new Date("2026-12-07T13:30:00Z"), (slot, d) => slot === "ny_open" && d === "2026-12-07"), null);
});
