import type Stripe from "stripe";
import { eq } from "drizzle-orm";
import { db, subscriptionsTable } from "./db.js";
import { logger } from "./logger.js";
import { getStripe } from "./stripeClient.js";
import { liveBase } from "./autotraderAccess.js";
import { isEntitled } from "./subscriptionUtils.js";
import {
  AUTOTRADER_TIERS,
  BILLING_INTERVALS,
  fallbackTable,
  lookupKeyFor,
  parseLookupKey,
  tierForBasePlan,
  type AutotraderTier,
  type BillingInterval,
  type PriceTable,
} from "./autotraderPricing.js";

// Stripe side of the Auto Trader pricing (lib/autotraderPricing.ts has the tiers).

let cache: { at: number; table: PriceTable; complete: boolean } | null = null;

/**
 * The six prices from Stripe, by lookup key (10-minute cache). Prices missing
 * in Stripe keep priceId null, and checkout refuses those.
 */
export async function loadAutotraderPrices(stripe: Stripe | null = getStripe()): Promise<{ table: PriceTable; complete: boolean }> {
  // Prices are found by lookup key; STRIPE_PRICE_AUTOTRADER (the product) is optional.
  if (!stripe) return { table: fallbackTable(), complete: false };
  if (cache && Date.now() - cache.at < 600_000) return cache;
  const table = fallbackTable();
  let found = 0;
  try {
    const keys = AUTOTRADER_TIERS.flatMap((t) => BILLING_INTERVALS.map((i) => lookupKeyFor(t, i)));
    const prices = await stripe.prices.list({ lookup_keys: keys, active: true, limit: 20 });
    for (const p of prices.data) {
      const k = parseLookupKey(p.lookup_key);
      if (!k || p.unit_amount === null) continue;
      table[k.tier][k.interval] = { priceId: p.id, unitAmount: p.unit_amount, currency: p.currency, interval: k.interval };
      found++;
    }
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err) }, "[stripe] could not read the Auto Trader prices");
    return { table, complete: false };
  }
  cache = { at: Date.now(), table, complete: found === keys6() };
  return cache;
}
const keys6 = () => AUTOTRADER_TIERS.length * BILLING_INTERVALS.length;

/** For tests. */
export function clearAutotraderPriceCache(): void {
  cache = null;
}

/**
 * Moves a member's live Auto Trader subscription to the price that matches
 * their current base plan, from the next renewal (no proration, same billing
 * interval). Called after any base-plan subscription change. Safe to call any
 * time: it does nothing when the price already matches.
 */
export async function syncAutotraderTier(userId: string): Promise<{ changed: boolean; tier?: AutotraderTier }> {
  const stripe = getStripe();
  if (!stripe) return { changed: false };
  const subs = await db.select().from(subscriptionsTable).where(eq(subscriptionsTable.userId, userId));
  const now = new Date();
  const addon = subs.find((s) => s.plan === "autotrader" && isEntitled(s, now) && String(s.cancelAtPeriodEnd) !== "true");
  if (!addon) return { changed: false };
  const target = tierForBasePlan(liveBase(subs, now)?.plan ?? null);
  try {
    const sub = await stripe.subscriptions.retrieve(addon.stripeSubscriptionId);
    const item = sub.items.data[0];
    if (!item) return { changed: false };
    const current = parseLookupKey(item.price.lookup_key);
    const interval: BillingInterval = current?.interval ?? (item.price.recurring?.interval === "year" ? "year" : "month");
    if (current?.tier === target) return { changed: false, tier: target };
    const { table } = await loadAutotraderPrices(stripe);
    const priceId = table[target][interval].priceId;
    if (!priceId) {
      logger.warn({ userId, target, interval }, "[autotrader] no Stripe price for this tier; Auto Trader price left as is");
      return { changed: false };
    }
    await stripe.subscriptions.update(sub.id, {
      items: [{ id: item.id, price: priceId }],
      proration_behavior: "none",
      metadata: { ...sub.metadata, autotraderTier: target, interval },
    });
    logger.info({ userId, subscriptionId: sub.id, from: current?.tier ?? null, to: target }, "[autotrader] price follows the base plan from next renewal");
    return { changed: true, tier: target };
  } catch (err) {
    logger.error({ err, userId }, "[autotrader] could not move the Auto Trader to its new price");
    return { changed: false };
  }
}
