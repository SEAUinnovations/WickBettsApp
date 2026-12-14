import { test } from "node:test";
import assert from "node:assert/strict";
import { describeTickError } from "./tickError.js";

test("describeTickError: readable cause with a timestamp, not the SQL", () => {
  const at = new Date("2026-12-11T14:32:15Z");
  const err = Object.assign(new Error('Failed query: select "id" from "crypto_positions" where status = $1\nparams: open'), { cause: new Error("timeout exceeded when trying to connect") });
  assert.equal(describeTickError(err, at), "2026-12-11 14:32 UTC: Database connection timed out, so this check was skipped; the next one retries.");
  assert.equal(describeTickError(new Error("Failed query: select 1"), at), "2026-12-11 14:32 UTC: A database query failed; the next check retries.");
  assert.equal(describeTickError(new Error("RPC 429"), at), "2026-12-11 14:32 UTC: RPC 429");
});
