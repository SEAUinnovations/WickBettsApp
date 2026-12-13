import { test } from "node:test";
import assert from "node:assert/strict";
import { rekeyValue } from "./rekeyCore.js";

// Fake "encryption": prefix + reversed text, enough to test the checks.
const enc = (p: string) => `v1:${[...p].reverse().join("")}`;
const dec = (c: string) => {
  const [v, body] = [c.slice(0, c.indexOf(":")), c.slice(c.indexOf(":") + 1)];
  if (v === "v1d") return body;
  if (v === "v1") return [...body].reverse().join("");
  throw new Error("bad");
};

test("rekeyValue moves a v1d value to v1 after a round-trip check", () => {
  assert.deepEqual(rekeyValue("v1d:secret", dec, enc), { ok: true, value: "v1:terces" });
});

test("rekeyValue leaves anything else alone and reports why", () => {
  assert.equal(rekeyValue("v1:already", dec, enc).ok, false);
  const bad = rekeyValue("v1d:x", () => { throw new Error("wrong key"); }, enc);
  assert.equal(bad.ok, false);
  assert.match((bad as { error: string }).error, /can't decrypt/);
  // Still on the derived key (no AUTOTRADE_ENCRYPTION_KEY): refuse rather than rewrite as v1d.
  assert.equal(rekeyValue("v1d:x", dec, (p) => `v1d:${p}`).ok, false);
  // A broken encrypt that doesn't round-trip is caught before anything is saved.
  assert.equal(rekeyValue("v1d:x", dec, () => "v1:zzz").ok, false);
});
