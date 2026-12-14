import { test } from "node:test";
import assert from "node:assert/strict";
import { MAJORS_RULES, slippagePct, btcRegimeUp, channelLow, majorsEntry, majorsExit, majorsPlan, majorsSizeSol, pickSignals, toFourHour, type Candle } from "./majors.js";

const H = 3_600_000;
const bar = (t: number, c: number, v = 100, range = 1): Candle => ({ t, o: c, h: c + range, l: c - range, c, v });

test("toFourHour: aligns to UTC 4h buckets and drops incomplete bars", () => {
  const hourly = Array.from({ length: 10 }, (_, i) => ({ t: i * H, o: i, h: i + 0.5, l: i - 0.5, c: i + 0.2, v: 1 }));
  const b = toFourHour(hourly, 10 * H);
  assert.equal(b.length, 2); // hours 8–9 are an incomplete bar
  assert.deepEqual(b[0], { t: 0, o: 0, h: 3.5, l: -0.5, c: 3.2, v: 4 });
  // A bar still forming (ends after now) is not returned.
  assert.equal(toFourHour(hourly, 7.5 * H).length, 1);
});

test("regime: BTC above its 200-bar average", () => {
  const up = Array.from({ length: 200 }, (_, i) => bar(i * 4 * H, 100 + i));
  assert.equal(btcRegimeUp(up).up, true);
  const down = Array.from({ length: 200 }, (_, i) => bar(i * 4 * H, 300 - i));
  assert.equal(btcRegimeUp(down).up, false);
  assert.equal(btcRegimeUp(up.slice(0, 50)).up, false, "not enough history = no trades");
});

test("entry: breakout above the 20-bar high needs 1.2x volume", () => {
  const base = Array.from({ length: 30 }, (_, i) => bar(i * 4 * H, 100));
  const breakout = [...base, bar(30 * 4 * H, 105, 200)];
  const s = majorsEntry(breakout);
  assert.equal(s.ok, true, s.reason);
  assert.equal(s.breakoutLevel, 101);
  const thin = [...base, bar(30 * 4 * H, 105, 105)];
  assert.equal(majorsEntry(thin).ok, false);
  const none = [...base, bar(30 * 4 * H, 100.5, 300)];
  assert.equal(majorsEntry(none).ok, false);
});

test("plan and exits: -1R stop, break-even after +0.4R, 10-bar channel trail", () => {
  const p = majorsPlan(100, 2); // risk 6
  assert.equal(p.stop, 94);
  assert.ok(Math.abs(p.breakevenAt - 102.4) < 1e-9);
  const pos = { entry: 100, stop: p.stop, risk: p.risk, high: 100 };
  assert.equal(majorsExit(pos, 93.9).action, "sell");
  const held = majorsExit(pos, 101);
  assert.equal(held.action, "hold");
  assert.equal(held.stop, 94);
  // Up 0.4R: the stop moves above entry (costs covered).
  const be = majorsExit(pos, 102.5);
  assert.ok(be.stop > 100 && be.stop < 100.5, String(be.stop));
  const after = majorsExit({ ...pos, stop: be.stop, high: 102.5 }, 100.2);
  assert.equal(after.action, "sell");
  assert.match((after as { reason: string }).reason, /break-even/);
  // Channel exit on a closed bar.
  const ch = majorsExit({ ...pos, high: 110 }, 104, { close: 104, channelLow: 105 });
  assert.equal(ch.action, "sell");
});

test("channelLow: prior 10 bars, not the bar just closed", () => {
  const b = Array.from({ length: 12 }, (_, i) => ({ t: i, o: 10, h: 11, l: 10 - (i === 11 ? 5 : 0) - (i === 3 ? 2 : 0), c: 10, v: 1 }));
  assert.equal(channelLow(b), 8);
});

test("size: fixed risk, capped at the ceiling and free cash", () => {
  // 10 SOL equity, 1% risk = 0.1 SOL; stop 5% away -> 2 SOL, capped at 1.
  assert.equal(majorsSizeSol({ equitySol: 10, entry: 100, stop: 95, maxSol: 1, freeSol: 10, stageMult: 1 }), 1);
  // Half size in test stage: 0.05 / 0.2 = 0.25 SOL with a 20% stop.
  assert.equal(majorsSizeSol({ equitySol: 10, entry: 100, stop: 80, maxSol: 1, freeSol: 10, stageMult: 0.5 }), 0.25);
  assert.equal(majorsSizeSol({ equitySol: 10, entry: 100, stop: 95, maxSol: 1, freeSol: 0.3, stageMult: 1 }), 0.28);
  assert.equal(majorsSizeSol({ equitySol: 10, entry: 100, stop: 101, maxSol: 1, freeSol: 10, stageMult: 1 }), 0);
});

test("pickSignals: BTC, ETH, SOL first, within the open-slot limit", () => {
  const s = [{ symbol: "WIF" as const }, { symbol: "ETH" as const }, { symbol: "BTC" as const }, { symbol: "BONK" as const }];
  assert.deepEqual(pickSignals(s, MAJORS_RULES.maxOpen - 2).map((x) => x.symbol), ["BTC", "ETH"]);
  assert.equal(pickSignals(s, MAJORS_RULES.maxOpen).length, 0);
});

test("pilot settings: risk % and max open, clamped to their limits", () => {
  // 0.25% of 10 SOL = 0.025 SOL at risk; 5% stop -> 0.5 SOL.
  assert.equal(majorsSizeSol({ equitySol: 10, entry: 100, stop: 95, maxSol: 1, freeSol: 10, stageMult: 1, riskPct: 0.25 }), 0.5);
  // 5% asked -> clamped to 2%: 0.2 / 0.05 = 4 -> capped at 1 SOL.
  assert.equal(majorsSizeSol({ equitySol: 10, entry: 100, stop: 95, maxSol: 1, freeSol: 10, stageMult: 1, riskPct: 5 }), 1);
  const s = [{ symbol: "SOL" as const }, { symbol: "BTC" as const }];
  assert.deepEqual(pickSignals(s, 0, 1).map((x) => x.symbol), ["BTC"]);
  assert.equal(pickSignals(s, 1, 1).length, 0);
  assert.equal(pickSignals(s, 0, 99).length, 2, "max open never above 4");
});

test("slippagePct: positive means a worse fill than Coinbase", () => {
  assert.equal(slippagePct("buy", 101, 100), 1);
  assert.equal(slippagePct("sell", 99.5, 100), 0.5);
  assert.equal(slippagePct("buy", 99, 100), -1);
  assert.equal(slippagePct("buy", 100, null), null);
});
