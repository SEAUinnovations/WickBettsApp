import { test } from "node:test";
import assert from "node:assert/strict";
import { AUTOTRADER_LIST_PRICES, fallbackTable, lookupKeyFor, parseInterval, parseLookupKey, tierForBasePlan, yearlySwitchRule } from "./autotraderPricing.js";

test("the base plan sets the Auto Trader price; the discount stops at Signals", () => {
  assert.equal(tierForBasePlan(null), "standalone");
  assert.equal(tierForBasePlan("membership"), "membership");
  assert.equal(tierForBasePlan("signals"), "signals");
  assert.equal(tierForBasePlan("mentorship"), "signals", "Mentorship pays the Signals price, no deeper discount");
  assert.equal(tierForBasePlan("autotrader"), "standalone");
});

test("list prices (no data fee): standalone is 2x Membership's, yearly is 10x monthly", () => {
  assert.equal(AUTOTRADER_LIST_PRICES.standalone.month, 2 * AUTOTRADER_LIST_PRICES.membership.month);
  assert.deepEqual(AUTOTRADER_LIST_PRICES, {
    standalone: { month: 19800, year: 198000 },
    membership: { month: 9900, year: 99000 },
    signals: { month: 7900, year: 79000 },
  });
  for (const t of Object.values(AUTOTRADER_LIST_PRICES)) assert.equal(t.year, 10 * t.month);
});

test("lookup keys round-trip and reject anything else", () => {
  for (const tier of ["standalone", "membership", "signals"] as const)
    for (const interval of ["month", "year"] as const) assert.deepEqual(parseLookupKey(lookupKeyFor(tier, interval)), { tier, interval });
  assert.equal(parseLookupKey("autotrader_mentorship_month"), null);
  assert.equal(parseLookupKey(null), null);
  assert.equal(parseLookupKey("price_123"), null);
});

test("interval defaults to monthly", () => {
  assert.equal(parseInterval("year"), "year");
  assert.equal(parseInterval("month"), "month");
  assert.equal(parseInterval(undefined), "month");
  assert.equal(parseInterval("weekly"), "month");
});

test("fallback table has every tier and interval, without Stripe ids", () => {
  const t = fallbackTable();
  assert.equal(t.signals.year.unitAmount, 79000);
  assert.equal(t.standalone.month.priceId, null);
});

test("switching to yearly: free during the trial, charged now (with credit) after it, refused otherwise", () => {
  assert.deepEqual(yearlySwitchRule({ status: "trialing", interval: "month", cancelAtPeriodEnd: false }), { ok: true, proration: "none", chargesNow: false });
  assert.deepEqual(yearlySwitchRule({ status: "active", interval: "month", cancelAtPeriodEnd: false }), { ok: true, proration: "always_invoice", chargesNow: true });
  const reason = (s: Parameters<typeof yearlySwitchRule>[0]) => {
    const r = yearlySwitchRule(s);
    return r.ok ? null : r.reason;
  };
  assert.equal(reason({ status: "active", interval: "year", cancelAtPeriodEnd: false }), "already_yearly");
  assert.equal(reason({ status: "active", interval: "month", cancelAtPeriodEnd: true }), "cancelling");
  assert.equal(reason({ status: "past_due", interval: "month", cancelAtPeriodEnd: false }), "payment_problem");
  assert.equal(reason({ status: "unpaid", interval: "month", cancelAtPeriodEnd: false }), "payment_problem");
  assert.equal(reason({ status: "canceled", interval: "month", cancelAtPeriodEnd: false }), "not_active");
});
