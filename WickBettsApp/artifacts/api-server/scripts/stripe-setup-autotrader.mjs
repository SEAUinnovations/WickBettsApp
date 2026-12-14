#!/usr/bin/env node
/**
 * Creates the WickBetts Auto Trader product and its six prices in Stripe.
 * Safe to run again: it finds what already exists by lookup key and only adds
 * what's missing. Run it once with your TEST key and once with your LIVE key.
 *
 *   STRIPE_SECRET_KEY=sk_test_... node scripts/stripe-setup-autotrader.mjs
 *   STRIPE_SECRET_KEY=sk_live_... node scripts/stripe-setup-autotrader.mjs
 *
 * Or with the key already in Railway:  railway run node artifacts/api-server/scripts/stripe-setup-autotrader.mjs
 *
 * At the end it prints the product id. Put it in Railway as
 * STRIPE_PRICE_AUTOTRADER (optional: checkout finds the prices by lookup key,
 * the variable just lets dashboard-made subscriptions map to the Auto Trader).
 *
 * Prices (keep in step with src/lib/autotraderPricing.ts):
 * (each includes the $50/mo real-time data fee)
 *   autotrader_standalone_month  $248   autotrader_standalone_year  $2,480
 *   autotrader_membership_month  $149   autotrader_membership_year  $1,490
 *   autotrader_signals_month     $129   autotrader_signals_year     $1,290
 *
 * If a price already exists at an old amount, a new price is created, the
 * lookup key moves to it and the old one is archived (existing subscribers
 * keep their old price until you move them in Stripe).
 */
import Stripe from "stripe";

const key = process.env.STRIPE_SECRET_KEY;
if (!key) {
  console.error("Set STRIPE_SECRET_KEY first (sk_test_... or sk_live_...).");
  process.exit(1);
}
const stripe = new Stripe(key);
const mode = key.startsWith("sk_live_") || key.startsWith("rk_live_") ? "LIVE" : "TEST";

const PRICES = [
  ["standalone", "month", 24800, "Auto Trader (no plan), monthly"],
  ["standalone", "year", 248000, "Auto Trader (no plan), yearly"],
  ["membership", "month", 14900, "Auto Trader with Membership, monthly"],
  ["membership", "year", 149000, "Auto Trader with Membership, yearly"],
  ["signals", "month", 12900, "Auto Trader with Signals or Mentorship, monthly"],
  ["signals", "year", 129000, "Auto Trader with Signals or Mentorship, yearly"],
];
const lookup = (tier, interval) => `autotrader_${tier}_${interval}`;

async function main() {
  console.log(`Stripe ${mode} mode`);
  const keys = PRICES.map(([t, i]) => lookup(t, i));
  const existing = await stripe.prices.list({ lookup_keys: keys, active: true, limit: 20, expand: ["data.product"] });

  // One product for all six prices: reuse the product of any existing price, else find or create it.
  let product = existing.data.map((p) => p.product).find((p) => p && typeof p === "object" && !p.deleted) ?? null;
  if (!product) {
    const found = await stripe.products.search({ query: "metadata['plan']:'autotrader'", limit: 1 }).catch(() => ({ data: [] }));
    product = found.data[0] ?? null;
  }
  if (!product) {
    product = await stripe.products.create({
      name: "WickBetts Auto Trader",
      description: "Your WickBetts bot: strategies, Bot World, and an approval on every order. Price depends on your WickBetts plan.",
      metadata: { plan: "autotrader" },
    });
    console.log(`Created product ${product.id}`);
  } else {
    console.log(`Using product ${product.id}`);
  }

  for (const [tier, interval, cents, nickname] of PRICES) {
    const k = lookup(tier, interval);
    const have = existing.data.find((p) => p.lookup_key === k);
    if (have) {
      const ok = have.unit_amount === cents && have.recurring?.interval === interval;
      if (ok) {
        console.log(`ok      ${k}  ${have.id}  $${cents / 100}/${interval}`);
        continue;
      }
      console.log(`update  ${k}  was $${(have.unit_amount ?? 0) / 100}/${have.recurring?.interval}, now $${cents / 100}/${interval}`);
    }
    const p = await stripe.prices.create({
      transfer_lookup_key: Boolean(have),
      product: product.id,
      currency: "usd",
      unit_amount: cents,
      recurring: { interval },
      lookup_key: k,
      nickname,
      metadata: { plan: "autotrader", autotraderTier: tier, interval },
    });
    console.log(`created ${k}  ${p.id}  $${cents / 100}/${interval}`);
    if (have) {
      await stripe.prices.update(have.id, { active: false });
      console.log(`        archived old price ${have.id}`);
    }
  }

  console.log(`\nDone. Railway variable (optional): STRIPE_PRICE_AUTOTRADER=${product.id}`);
}

main().catch((err) => {
  console.error(err?.message ?? err);
  process.exit(1);
});
