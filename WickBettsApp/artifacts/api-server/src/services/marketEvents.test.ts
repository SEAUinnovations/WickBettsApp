import { test } from "node:test";
import assert from "node:assert/strict";
import { earningsEvent, eventApplies, londonOffsetHours, scheduledEvents } from "./marketEvents.js";

const iso = (t: number) => new Date(t).toISOString();
const find = (evs: ReturnType<typeof scheduledEvents>, prefix: string) => evs.filter((e) => e.name.startsWith(prefix));

test("2027 Fed: seven decisions, none in October (strategy-only) or December (moved to Nov 17)", () => {
  const fomc = find(scheduledEvents(Date.UTC(2027, 0, 1), Date.UTC(2027, 11, 31)), "FOMC");
  assert.equal(fomc.length, 7);
  assert.deepEqual(fomc.map((e) => iso(e.at).slice(0, 10)), ["2027-01-27", "2027-03-17", "2027-04-28", "2027-06-09", "2027-07-28", "2027-09-15", "2027-11-17"]);
  assert.equal(iso(fomc[3].at), "2027-06-09T18:00:00.000Z"); // 14:00 EDT
});

test("2027 official US data: holiday shifts and DST handled", () => {
  const evs = scheduledEvents(Date.UTC(2027, 0, 1), Date.UTC(2027, 11, 31));
  assert.equal(iso(find(evs, "US jobs")[0].at), "2027-01-08T13:30:00.000Z"); // Jan 1 holiday → Jan 8
  assert.equal(find(evs, "US CPI").length, 12);
  assert.equal(iso(find(evs, "US CPI")[3].at), "2027-04-13T12:30:00.000Z"); // 08:30 EDT
  assert.equal(find(evs, "US PCE").length, 12);
  assert.equal(find(evs, "US GDP").length, 4);
  assert.equal(find(evs, "US PPI").length, 12);
  assert.ok(find(evs, "US retail").length >= 11);
  assert.ok(evs.filter((e) => /^US (CPI|jobs|PCE|GDP|PPI)/.test(e.name)).every((e) => !e.approximate));
});

test("central banks: BoE at noon London (BST-aware), BoJ blocks only GBPJPY", () => {
  const evs = scheduledEvents(Date.UTC(2027, 0, 1), Date.UTC(2027, 11, 31));
  const boe = find(evs, "Bank of England");
  assert.equal(boe.length, 8);
  assert.equal(iso(boe[0].at), "2027-02-04T12:00:00.000Z");
  assert.equal(iso(boe[3].at), "2027-06-17T11:00:00.000Z");
  assert.equal(londonOffsetHours(2027, 6, 1), 1);
  const boj = find(evs, "Bank of Japan");
  assert.equal(boj.length, 8);
  assert.equal(eventApplies(boj[0], "fx"), true);
  assert.equal(eventApplies(boj[0], "metal"), false);
});

test("ISM surveys are medium impact with shorter windows", () => {
  const ism = find(scheduledEvents(Date.UTC(2027, 1, 1), Date.UTC(2027, 1, 28)), "ISM");
  assert.equal(ism.length, 2);
  assert.ok(ism.every((e) => e.impact === "medium" && e.beforeMs === 5 * 60_000));
});

test("history before official tables uses flagged estimates", () => {
  const evs = scheduledEvents(Date.UTC(2026, 2, 1), Date.UTC(2026, 2, 31));
  const cpi = find(evs, "US CPI");
  assert.equal(cpi.length, 1);
  assert.equal(cpi[0].approximate, true);
  assert.match(cpi[0].name, /approx/);
});

test("earnings block the indexes from 15:45 ET to 10:00 ET next trading day", () => {
  const e = earningsEvent("NVDA", new Date(Date.UTC(2027, 1, 24))); // Wednesday
  assert.equal(iso(e.at - e.beforeMs), "2027-02-24T20:45:00.000Z");
  assert.equal(iso(e.at + e.afterMs), "2027-02-25T15:00:00.000Z");
  assert.equal(eventApplies(e, "index"), true);
  assert.equal(eventApplies(e, "metal"), false);
  const fri = earningsEvent("AAPL", new Date(Date.UTC(2027, 0, 29))); // Friday → Monday open
  assert.equal(iso(fri.at + fri.afterMs), "2027-02-01T15:00:00.000Z");
});
