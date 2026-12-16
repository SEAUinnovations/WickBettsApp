import { test } from "node:test";
import assert from "node:assert/strict";
import { fmtClock, fmtDateTime, setDisplayTimeZone, zoneAbbr } from "./displayTime";
const t = Date.UTC(2026, 11, 16, 13, 5); // 13:05 UTC
test("clock times follow the chosen zone, with its label", () => {
  setDisplayTimeZone("UTC"); assert.equal(fmtClock(t), "1:05 PM UTC");
  setDisplayTimeZone("America/Chicago"); assert.equal(fmtClock(t), "7:05 AM CT");
  setDisplayTimeZone("America/New_York"); assert.equal(fmtClock(t), "8:05 AM ET"); assert.equal(fmtDateTime(t), "Dec 16, 8:05 AM ET");
  setDisplayTimeZone("Not/AZone"); assert.equal(zoneAbbr(), "ET"); // invalid → default
});
