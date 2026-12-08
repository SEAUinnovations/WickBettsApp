import { test } from "node:test";
import assert from "node:assert/strict";
import { _resetLive, livePnl, livePrice, onBreakout, setLive, type Breakout } from "./livePrices.js";

test("streamed prices are shown in GenesisFX terms once the gap is measured", () => {
  _resetLive();
  const t = 1_000_000;
  setLive("NAS100", 26000, "oanda", t);
  // Not compared yet: no corrected price from the stream alone.
  assert.equal(livePrice("NAS100", t + 4_000), null);
  setLive("NAS100", 26004, "tradelocker", t + 1_000); // GenesisFX 4 points above OANDA
  assert.equal(livePrice("NAS100", t + 1_500)!.source, "tradelocker");
  setLive("NAS100", 26050, "oanda", t + 6_000);
  const lp = livePrice("NAS100", t + 6_500)!;
  assert.equal(lp.source, "oanda");
  assert.equal(lp.corrected, true);
  assert.equal(lp.price, 26054);
  // Stale everything: nothing.
  assert.equal(livePrice("NAS100", t + 60_000), null);
});

test("open P&L scales to the live price", () => {
  assert.equal(livePnl(100, 100, 110, 120), 200);
  assert.equal(livePnl(-50, 100, 95, 90), -100);
  assert.equal(livePnl(null, 100, 110, 120), null);
});

test("breakout through the previous 15-minute range fires once", () => {
  _resetLive();
  const seen: Breakout[] = [];
  onBreakout((b) => seen.push(b));
  const t0 = Math.floor(10_000_000_000 / 900_000) * 900_000;
  // Range 100–102 in the first 15 minutes.
  for (const [dt, p] of [[0, 101], [60_000, 102], [120_000, 100], [300_000, 101]] as const) setLive("XAUUSD", p, "oanda", t0 + dt);
  // Next window: inside, then through the high by more than the margin.
  setLive("XAUUSD", 101.5, "oanda", t0 + 900_000 + 10_000);
  assert.equal(seen.length, 0);
  setLive("XAUUSD", 102.5, "oanda", t0 + 900_000 + 20_000);
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.dir, "up");
  assert.equal(seen[0]!.level, 102);
  setLive("XAUUSD", 102.8, "oanda", t0 + 900_000 + 30_000);
  assert.equal(seen.length, 1, "cooldown");
});
