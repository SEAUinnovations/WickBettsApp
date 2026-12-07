import { test } from "node:test";
import assert from "node:assert/strict";
import { contractsFor, explainAuth, toTick, tvBaseUrl } from "./tradovate.js";

test("sign-in responses are explained", () => {
  assert.equal(explainAuth({ accessToken: "x" }), null);
  assert.match(explainAuth({ "p-ticket": "t", "p-time": 15, "p-captcha": true })!, /captcha/);
  assert.match(explainAuth({ errorText: "Incorrect username or password" })!, /Incorrect username/);
  assert.match(explainAuth({})!, /cid/);
  assert.equal(tvBaseUrl("demo"), "https://demo.tradovateapi.com/v1");
});

test("ticks and contract sizing", () => {
  assert.equal(toTick(21000.37, 0.25), 21000.25);
  assert.equal(toTick(31.2371, 0.005), 31.235);
  assert.equal(toTick(44012.6, 1), 44013);
  // $100 risk, 20-pt MNQ stop ($2/pt) → $40 per contract → 2 contracts
  assert.equal(contractsFor(100, 20, 2, 20), 2);
  assert.equal(contractsFor(100, 60, 2, 20), 0); // one contract would risk $120
  assert.equal(contractsFor(10_000, 1, 2, 20), 20); // capped
});
