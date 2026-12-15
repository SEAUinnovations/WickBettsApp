import { test } from "node:test";
import assert from "node:assert/strict";
import { billingEmail, invoiceSubscriptionId } from "./billingEmails.js";

test("payment failed email names the plan, amount, retry date and links to the Auto Trader", () => {
  const m = billingEmail("payment_failed", { name: "Sam Lee", plan: "autotrader", amountCents: 9900, currency: "usd", nextAttempt: new Date("2026-12-20T12:00:00Z") });
  assert.equal(m.subject, "Your Auto Trader payment didn't go through");
  assert.match(m.text, /Hi Sam,/);
  assert.match(m.text, /\$99 for Auto Trader/);
  assert.match(m.text, /December 20/);
  assert.equal(m.ctaPath, "/autotrader");
  assert.match(m.html, /Update my card/);
});

test("trial ending email states the end date and the charge", () => {
  const m = billingEmail("trial_ending", { plan: "autotrader", amountCents: 19800, currency: "usd", date: new Date("2026-12-28T00:00:00Z") });
  assert.equal(m.subject, "Your Auto Trader free trial ends December 28");
  assert.match(m.text, /charged \$198/);
  assert.match(m.text, /^Hi,/);
});

test("other plans link to the profile page and escape names", () => {
  const m = billingEmail("payment_failed", { name: "<b>x</b>", plan: "membership", amountCents: 5000, currency: "usd" });
  assert.equal(m.ctaPath, "/app/profile");
  assert.ok(!m.html.includes("<b>x</b>"));
});

test("invoice subscription id is read from old and new API shapes", () => {
  assert.equal(invoiceSubscriptionId({ subscription: "sub_1" } as never), "sub_1");
  assert.equal(invoiceSubscriptionId({ parent: { subscription_details: { subscription: "sub_2" } } } as never), "sub_2");
  assert.equal(invoiceSubscriptionId({} as never), null);
});
