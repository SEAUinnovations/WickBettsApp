import { test } from "node:test";
import assert from "node:assert/strict";
import { chooseContract, rankFits, rateTicker, type ChainRow } from "./affordability.js";

const row = (strike: number, type: "call" | "put", ask: number, delta: number | null, bid = ask * 0.95): ChainRow => ({ strike, type, ask, bid, delta });

test("picks the nearest contract in the 0.30–0.55 delta band, never a lottery ticket", () => {
  const rows = [row(100, "call", 3.2, 0.52), row(101, "call", 2.6, 0.45), row(103, "call", 1.4, 0.3), row(108, "call", 0.2, 0.08), row(97, "put", 1.1, -0.3), row(99, "put", 2.0, -0.47)];
  const c = chooseContract(rows, 100.2, "call")!;
  assert.equal(c.strike, 100); // at the money, delta 0.52: in the band
  assert.equal(c.cost, 320);
  // Outside the band near the money → the nearest in-band strike further out.
  assert.equal(chooseContract([row(100, "call", 4, 0.62), ...rows.slice(1)], 100.2, "call")!.strike, 101);
  assert.ok(c.movePays! > 10 && c.movePays! < 20, String(c.movePays));
  assert.equal(chooseContract(rows, 100.2, "put")!.strike, 99);
  // Only far-out contracts left: none.
  assert.equal(chooseContract([row(110, "call", 0.1, 0.05)], 100, "call"), null);
});

test("fit for a $500 account: half the account per entry", () => {
  const base = { group: "semis", onWatchlist: false, spot: 20, volume: 30_000_000, expiry: "2026-12-18" };
  const cheap = rateTicker({ ...base, ticker: "F", call: { strike: 20, ask: 0.4, bid: 0.39, delta: 0.45, cost: 40, spreadPct: 2.5, movePays: 21 }, put: { strike: 20, ask: 0.45, bid: 0.43, delta: -0.45, cost: 45, spreadPct: 4.5, movePays: 18 } }, 500);
  assert.equal(cheap.fit, "comfortable");
  assert.equal(cheap.contracts, 5);
  const mid = rateTicker({ ...base, ticker: "AMD", call: { strike: 150, ask: 2.0, bid: 1.9, delta: 0.45, cost: 200, spreadPct: 5, movePays: 30 }, put: null }, 500);
  assert.equal(mid.fit, "fits");
  const big = rateTicker({ ...base, ticker: "AVGO", call: { strike: 400, ask: 9, bid: 8.8, delta: 0.45, cost: 900, spreadPct: 2, movePays: 18 }, put: null }, 500);
  assert.equal(big.fit, "too_big");
  assert.match(big.note, /over the \$250 entry budget/);
  // A bigger account fits it.
  assert.equal(rateTicker({ ...base, ticker: "AVGO", call: big.call, put: null }, 5000).fit, "comfortable");
  // Money already in open contracts shrinks the budget: $350 open leaves $150.
  assert.equal(rateTicker({ ...base, ticker: "AMD", call: mid.call, put: null }, 500, 350).fit, "too_big");
  const ranked = rankFits([big, mid, cheap]);
  assert.deepEqual(ranked.map((r) => r.ticker), ["F", "AMD", "AVGO"]);
});
