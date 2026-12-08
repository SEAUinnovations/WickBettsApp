import { test } from "node:test";
import assert from "node:assert/strict";
import { buildBoard, parseScreener } from "./marketBoard.js";

test("screener rows parse ($, %, commas) and the board groups by sector, sized by cap", () => {
  const rows = parseScreener({
    data: {
      rows: [
        { symbol: "NVDA", name: "NVIDIA", lastsale: "$129.62", pctchange: "-0.96%", marketCap: "3,150,000,000,000", sector: "Technology", country: "United States" },
        { symbol: "MSFT", name: "Microsoft", lastsale: "$500.00", pctchange: "3.82%", marketCap: "3,700,000,000,000", sector: "Technology", country: "United States" },
        { symbol: "JPM", name: "JPMorgan", lastsale: "$300", pctchange: "-1.35%", marketCap: "800,000,000,000", sector: "Finance", country: "United States" },
        { symbol: "TINY", name: "Tiny Co", lastsale: "$3", pctchange: "9%", marketCap: "50,000,000", sector: "Technology", country: "United States" },
        { symbol: "SMCI", name: "Super Micro", lastsale: "$22.15", pctchange: "-4.05%", marketCap: "13,000,000,000", sector: "Technology", country: "United States" },
        { symbol: "TSM", name: "TSMC", lastsale: "$338", pctchange: "-0.8%", marketCap: "1,700,000,000,000", sector: "Technology", country: "Taiwan" },
        { symbol: "BAD", name: "No cap", lastsale: "$1", pctchange: "1%", marketCap: "", sector: "Technology" },
      ],
    },
  });
  assert.equal(rows.length, 6);
  assert.equal(rows[0]!.price, 129.62);
  assert.equal(rows[0]!.pct, -0.96);
  const b = buildBoard(rows, [{ s: "^GSPC", label: "S&P 500", price: 6000, pct: 0.3 }], 1);
  const tech = b.sectors.find((s) => s.name === "Technology")!;
  assert.deepEqual(tech.stocks.map((s) => s.s).sort(), ["MSFT", "NVDA", "SMCI", "TSM"], "small caps out unless on the watchlist; foreign watchlist names kept");
  assert.equal(b.sectors[0]!.name, "Technology", "largest sector first");
  assert.ok(tech.pct > 0, "cap-weighted: MSFT's gain outweighs NVDA's dip");
  assert.equal(tech.stocks.find((s) => s.s === "NVDA")!.watch, "semis");
  const semis = b.groups.find((g) => g.id === "semis")!;
  assert.equal(semis.leader, "TSM");
  assert.equal(semis.laggard, "SMCI");
  assert.ok(b.groups.find((g) => g.id === "banks")!.stocks.some((s) => s.s === "JPM"));
  assert.equal(b.breadth.up, 1);
  assert.equal(b.breadth.down, 4);
});
