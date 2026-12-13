// Checkout and the Stripe webhook both have to know the Auto Trader plan.
// Env is set before the modules load (they read STRIPE_PRICE_* at import).
import { test } from "node:test";
import assert from "node:assert/strict";

process.env.STRIPE_PRICE_SIGNALS = "price_signals_test";
process.env.STRIPE_PRICE_MEMBERSHIP = "prod_membership_test";
process.env.STRIPE_PRICE_AUTOTRADER = "prod_autotrader_test";

test("a Stripe subscription maps to the Auto Trader plan by metadata or by its product/price", async () => {
  const { resolvePlanForSubscription } = await import("./subscriptionSync.js");
  const mk = (meta: Record<string, string>, price: { id: string; product: string }) => ({ metadata: meta, items: { data: [{ price }] } }) as never;
  // Our own checkout writes plan metadata.
  assert.equal(resolvePlanForSubscription(mk({ plan: "autotrader" }, { id: "price_x", product: "prod_x" })), "autotrader");
  // Made in the Stripe dashboard (no metadata): matched by the configured product.
  assert.equal(resolvePlanForSubscription(mk({}, { id: "price_y", product: "prod_autotrader_test" })), "autotrader");
  // Other plans are unchanged.
  assert.equal(resolvePlanForSubscription(mk({}, { id: "price_signals_test", product: "prod_s" })), "signals");
  assert.equal(resolvePlanForSubscription(mk({}, { id: "price_z", product: "prod_membership_test" })), "membership");
});

test("checkout knows each plan's configured Stripe price", async () => {
  const { priceEnvFor } = await import("../routes/stripe.js");
  assert.equal(priceEnvFor("autotrader"), "prod_autotrader_test");
  assert.equal(priceEnvFor("signals"), "price_signals_test");
  assert.equal(priceEnvFor("membership"), "prod_membership_test");
});
