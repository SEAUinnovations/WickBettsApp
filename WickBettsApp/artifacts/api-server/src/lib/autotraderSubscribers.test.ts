import { test } from "node:test";
import assert from "node:assert/strict";
import { subscriberRow, summarizeSubscribers, type SubscriberRow } from "./autotraderSubscribers.js";

const row = (over: Partial<SubscriberRow>): SubscriberRow => ({
  subscriptionId: "sub", customerId: "cus", userId: null, email: null, name: null, status: "active", tier: "membership",
  interval: "month", amountCents: 9900, currency: "usd", trialEnd: null, renewsAt: null, cancelAtPeriodEnd: false, createdAt: "2026-12-01T00:00:00Z", ...over,
});

test("MRR counts paying subscribers, yearly as a twelfth; trials counted apart", () => {
  const s = summarizeSubscribers([
    row({}),
    row({ interval: "year", amountCents: 198000 }),
    row({ status: "trialing", amountCents: 7900 }),
    row({ status: "past_due" }),
    row({ status: "active", cancelAtPeriodEnd: true }),
    row({ status: "canceled" }),
  ]);
  assert.equal(s.total, 6);
  assert.equal(s.active, 3);
  assert.equal(s.trialing, 1);
  assert.equal(s.pastDue, 1);
  assert.equal(s.cancelling, 1);
  assert.equal(s.mrrCents, 9900 + 16500);
  assert.equal(s.trialMrrCents, 7900);
});

test("a Stripe subscription on an autotrader price becomes a row; others are skipped", () => {
  const sub = {
    id: "sub_1", customer: "cus_1", status: "trialing", trial_end: 1798000000, cancel_at_period_end: false, created: 1797000000,
    items: { data: [{ current_period_end: 1798000000, price: { lookup_key: "autotrader_signals_year", unit_amount: 79000, currency: "usd", recurring: { interval: "year" } } }] },
  };
  const r = subscriberRow(sub as never)!;
  assert.equal(r.tier, "signals");
  assert.equal(r.interval, "year");
  assert.equal(r.amountCents, 79000);
  assert.ok(r.trialEnd);
  const other = { ...sub, items: { data: [{ price: { lookup_key: "membership_month", unit_amount: 5000, currency: "usd" } }] } };
  assert.equal(subscriberRow(other as never), null);
});
