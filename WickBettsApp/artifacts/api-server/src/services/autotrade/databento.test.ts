import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { aggregate, applyRecord, authLine, contractFor, cramResponse, futuresBars, px, subscribeLine, tsMs } from "./databento.js";

test("CRAM auth, auth and subscription lines", () => {
  const key = "db-ABCDEFGHIJKLMNOPQRSTUVWXYZ12345";
  const h = createHash("sha256").update(`chal|${key}`).digest("hex");
  assert.equal(cramResponse("chal", key), `${h}-12345`);
  assert.match(authLine("chal", key), /^auth=[0-9a-f]{64}-12345\|dataset=GLBX\.MDP3\|encoding=json\|/);
  assert.equal(subscribeLine(["MNQ", "MES"], 0), "schema=ohlcv-1m|stype_in=continuous|symbols=MNQ.v.0,MES.v.0|snapshot=0|is_last=1|start=0\n");
});

test("prices and timestamps in either encoding", () => {
  assert.equal(px("21000250000000"), 21000.25);
  assert.equal(px("4108.500000000"), 4108.5);
  assert.equal(px(31.235), 31.235);
  assert.equal(tsMs("1654473600070314216"), 1654473600070);
  assert.equal(tsMs("2022-06-06T00:00:00.070314216Z"), Date.parse("2022-06-06T00:00:00.070Z"));
});

test("symbol mapping + 1-minute records roll into 5-minute bars", async () => {
  applyRecord({ hd: { rtype: 22, instrument_id: 42 }, stype_in_symbol: "MNQ.v.0", stype_out_symbol: "MNQZ6" });
  assert.equal(contractFor("MNQ"), "MNQZ6");
  const t0 = Math.floor(Date.now() / 300_000) * 300_000 - 600_000;
  for (let i = 0; i < 10; i++) {
    const p = 21000 + i;
    applyRecord({ hd: { rtype: 33, instrument_id: 42, ts_event: String((t0 + i * 60_000) * 1e6) }, open: String(p * 1e9), high: String((p + 1) * 1e9), low: String((p - 1) * 1e9), close: String((p + 0.5) * 1e9), volume: "10" });
  }
  const bars = await futuresBars("NAS100", 300_000, t0, t0 + 600_000);
  assert.equal(bars.length, 2);
  assert.deepEqual(bars[0], { t: t0, o: 21000, h: 21005, l: 20999, c: 21004.5, v: 50 });
  assert.equal(aggregate([], 300_000).length, 0);
});
