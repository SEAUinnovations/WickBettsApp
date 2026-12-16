import { test } from "node:test";
import assert from "node:assert/strict";
import { TradeLockerClient, type TlInstrument } from "./tradelocker.js";

const ins: TlInstrument = { tradableInstrumentId: 1, name: "XAUUSD", infoRouteId: 2, tradeRouteId: 3 };

test("lanes on the same market and timeframe share one history request", async () => {
  const client = Object.create(TradeLockerClient.prototype) as TradeLockerClient;
  (client as any).recentBars = new Map();
  let calls = 0;
  (client as any).fetchBars = async (_a: string, _i: TlInstrument, _r: string, from: number, to: number) => {
    calls++;
    const out = [];
    for (let t = Math.ceil(from / 900_000) * 900_000; t < to; t += 900_000) out.push({ t, o: 1, h: 2, l: 0, c: 1 });
    return out;
  };
  const now = Date.now();
  // Six lanes asking 15m history with different window lengths, at the same moment.
  const windows = [150, 200, 340, 400, 600, 840];
  const results = await Promise.all(windows.map((w) => client.getBars("acc", ins, "15m", now - w * 900_000, now)));
  assert.equal(calls, 1, "one request for all of them");
  for (const [i, w] of windows.entries()) {
    assert.ok(results[i]!.length >= w - 1 && results[i]!.length <= w + 1, `${w} bars → ${results[i]!.length}`);
    assert.ok(results[i]!.every((b) => b.t >= now - w * 900_000));
  }
  // A long grading range (well past 900 bars) goes straight to the broker.
  await client.getBars("acc", ins, "15m", now - 5000 * 900_000, now);
  assert.equal(calls, 2);
  // Another timeframe is its own fetch.
  await client.getBars("acc", ins, "1H", now - 100 * 3_600_000, now);
  assert.equal(calls, 3);
});
