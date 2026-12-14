// Checkout, cancel/resume and the Stripe webhook all have to know the Auto Trader plan.
// Env is set before the modules load (they read STRIPE_PRICE_* at import).
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.STRIPE_PRICE_SIGNALS = "price_signals_test";
process.env.STRIPE_PRICE_MEMBERSHIP = "prod_membership_test";
process.env.STRIPE_PRICE_AUTOTRADER = "prod_autotrader_test";

test("a Stripe subscription maps to the Auto Trader plan by metadata or by its product/price", async () => {
  const { resolvePlanForSubscription } = await import("./subscriptionSync.js");
  const mk = (meta: Record<string, string>, price: { id: string; product: string; lookup_key?: string }) => ({ metadata: meta, items: { data: [{ price }] } }) as never;
  assert.equal(resolvePlanForSubscription(mk({}, { id: "price_dash", product: "prod_other", lookup_key: "autotrader_signals_year" })), "autotrader", "by lookup key");
  assert.equal(resolvePlanForSubscription(mk({ plan: "autotrader" }, { id: "price_x", product: "prod_x" })), "autotrader");
  assert.equal(resolvePlanForSubscription(mk({}, { id: "price_y", product: "prod_autotrader_test" })), "autotrader");
  assert.equal(resolvePlanForSubscription(mk({}, { id: "price_signals_test", product: "prod_s" })), "signals");
  assert.equal(resolvePlanForSubscription(mk({}, { id: "price_z", product: "prod_membership_test" })), "membership");
});

test("checkout knows each plan's configured Stripe price", async () => {
  const { priceEnvFor } = await import("../routes/stripe.js");
  assert.equal(priceEnvFor("autotrader"), "prod_autotrader_test");
  assert.equal(priceEnvFor("signals"), "price_signals_test");
  assert.equal(priceEnvFor("membership"), "prod_membership_test");
});

test("cancel / resume act on the add-on only when asked, otherwise on the main plan", async () => {
  const { pickTarget } = await import("../routes/stripe.js");
  const now = Date.now();
  const subs = [
    { plan: "membership", status: "active", updatedAt: new Date(now - 86_400_000), currentPeriodEnd: new Date(now + 9e8) },
    { plan: "autotrader", status: "active", updatedAt: new Date(now), currentPeriodEnd: new Date(now + 9e8) },
  ];
  assert.equal(pickTarget(subs, { plan: "autotrader" })?.plan, "autotrader");
  assert.equal(pickTarget(subs, {})?.plan, "membership");
  assert.equal(pickTarget(subs, undefined)?.plan, "membership");
  assert.equal(pickTarget([subs[0]!], { plan: "autotrader" }), null);
});
