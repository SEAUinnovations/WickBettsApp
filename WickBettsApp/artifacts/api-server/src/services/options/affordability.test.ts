import { test } from "node:test";
import assert from "node:assert/strict";
import { chooseContract, rankFits, rateTicker, relVolume, type ChainRow } from "./affordability.js";

const row = (strike: number, type: "call" | "put", ask: number, delta: number | null, bid = ask * 0.95): ChainRow => ({ strike, type, ask, bid, delta });

test("picks the nearest at/just-OTM strike by distance, not delta", () => {
  const rows = [row(99, "call", 3.6, 0.6), row(100, "call", 3.2, 0.52), row(101, "call", 2.6, 0.45), row(108, "call", 0.2, 0.08), row(97, "put", 1.1, -0.3), row(100, "put", 2.0, -0.47)];
  const c = chooseContract(rows, 100.2, "call")!;
  assert.equal(c.strike, 100);
  assert.equal(c.cost, 320);
  // Delta doesn't move the pick: an odd delta on the nearest strike still gets it.
  assert.equal(chooseContract([row(100, "call", 3.2, 0.9), row(101, "call", 2.6, 0.45)], 100.2, "call")!.strike, 100);
  assert.equal(chooseContract(rows, 100.2, "put")!.strike, 100);
  // Only strikes more than 3% out: none.
  assert.equal(chooseContract([row(108, "call", 0.2, 0.08)], 100, "call"), null);
});

test("relative volume pro-rated through the session", () => {
  assert.equal(relVolume(1_000_000, 10_000_000, 9 * 60 + 45)!.toFixed(2), "1.00"); // 15 min in: 10% of a day expected
  assert.equal(relVolume(5_666_667, 10_000_000, 12 * 60 + 45)!.toFixed(2), "1.00"); // 3h15 in: ~57% expected (20% in the first half hour)
  assert.equal(relVolume(12_000_000, 10_000_000, 17 * 60), 1.2); // after the close: the whole day
  assert.equal(relVolume(0, 10_000_000, 600), null);
});

test("fit for a $500 account, ranked by flow", () => {
  const base = { group: "semis", onWatchlist: false, spot: 20, volume: 30_000_000, expiry: "2026-12-18" };
  const c = (cost: number) => ({ strike: 20, ask: cost / 100, bid: (cost / 100) * 0.97, delta: 0.45, cost, spreadPct: 3, movePays: 20 });
  const quiet = rateTicker({ ...base, ticker: "F", changePct: 0.1, rvol: 0.6, call: c(40), put: c(45) }, 500);
  const moving = rateTicker({ ...base, ticker: "SOFI", changePct: 3.2, rvol: 2.1, call: c(60), put: c(55) }, 500);
  assert.equal(quiet.fit, "comfortable");
  assert.equal(quiet.contracts, 5);
  assert.match(moving.note, /volume 2.1× normal · \+3.2% today/);
  const mid = rateTicker({ ...base, ticker: "AMD", changePct: 1, rvol: 1, call: c(200), put: null }, 500);
  assert.equal(mid.fit, "fits");
  const big = rateTicker({ ...base, ticker: "AVGO", changePct: 2, rvol: 2, call: c(900), put: null }, 500);
  assert.equal(big.fit, "too_big");
  assert.match(big.note, /over the \$250 entry budget/);
  assert.equal(rateTicker({ ...base, ticker: "AVGO", changePct: 2, rvol: 2, call: big.call, put: null }, 5000).fit, "comfortable");
  // $350 already in open contracts leaves $150 for the next entry.
  assert.equal(rateTicker({ ...base, ticker: "AMD", changePct: 1, rvol: 1, call: mid.call, put: null }, 500, 350).fit, "too_big");
  // No volume data: no crash, just no volume line.
  assert.doesNotMatch(rateTicker({ ...base, ticker: "X", changePct: null, rvol: null, call: c(40), put: null }, 500).note, /normal/);
  // The moving, high-volume name outranks the quiet one even though both fit comfortably.
  assert.deepEqual(rankFits([big, mid, quiet, moving]).map((r) => r.ticker), ["SOFI", "F", "AMD", "AVGO"]);
});
