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
  yearlySwitchRule,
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

/** The member's current Auto Trader subscription (not ended), newest first. */
async function currentAddon(userId: string) {
  const subs = await db.select().from(subscriptionsTable).where(eq(subscriptionsTable.userId, userId));
  const now = new Date();
  const addon = subs
    .filter((s) => s.plan === "autotrader" && isEntitled(s, now))
    .sort((a, b) => new Date(b.updatedAt ?? 0).getTime() - new Date(a.updatedAt ?? 0).getTime())[0];
  return addon ? { addon, tier: tierForBasePlan(liveBase(subs, now)?.plan ?? null) } : null;
}

export type YearlyQuote =
  | { canSwitch: false; interval: BillingInterval | null; reason?: string; error?: string }
  | { canSwitch: true; interval: "month"; yearly: { unitAmount: number; currency: string }; dueNow: number; trialEndsAt: string | null };

/**
 * What switching the Auto Trader to yearly would cost right now: the yearly
 * price for the member's tier, and what Stripe would charge today (0 during
 * the trial; otherwise the yearly price less the unused month).
 */
export async function autotraderYearlyQuote(userId: string): Promise<YearlyQuote> {
  const stripe = getStripe();
  const found = await currentAddon(userId);
  if (!stripe || !found) return { canSwitch: false, interval: null };
  const sub = await stripe.subscriptions.retrieve(found.addon.stripeSubscriptionId);
  const item = sub.items.data[0];
  if (!item) return { canSwitch: false, interval: null };
  const interval: BillingInterval = item.price.recurring?.interval === "year" ? "year" : "month";
  const rule = yearlySwitchRule({ status: sub.status, interval, cancelAtPeriodEnd: sub.cancel_at_period_end });
  if (!rule.ok) return { canSwitch: false, interval, reason: rule.reason, error: rule.error };
  const { table } = await loadAutotraderPrices(stripe);
  const yearly = table[found.tier].year;
  if (!yearly.priceId) return { canSwitch: false, interval, reason: "not_set_up", error: "Yearly billing isn't available right now." };
  let dueNow = 0;
  if (rule.chargesNow) {
    const preview = await stripe.invoices.createPreview({
      customer: typeof sub.customer === "string" ? sub.customer : sub.customer.id,
      subscription: sub.id,
      subscription_details: { items: [{ id: item.id, price: yearly.priceId }], proration_behavior: rule.proration },
    });
    dueNow = preview.amount_due;
  }
  return {
    canSwitch: true,
    interval: "month",
    yearly: { unitAmount: yearly.unitAmount, currency: yearly.currency },
    dueNow,
    trialEndsAt: sub.trial_end ? new Date(sub.trial_end * 1000).toISOString() : null,
  };
}

/**
 * Moves the member's Auto Trader to the yearly price for their tier. During
 * the trial nothing is charged; after it, Stripe charges the yearly price less
 * the unused month at once, and the switch is undone if that payment fails
 * (payment_behavior error_if_incomplete). The webhook then syncs the period.
 */
export async function switchAutotraderToYearly(userId: string): Promise<{ ok: true; charged: number } | { ok: false; status: number; error: string }> {
  const stripe = getStripe();
  if (!stripe) return { ok: false, status: 503, error: "Stripe is not configured." };
  const found = await currentAddon(userId);
  if (!found) return { ok: false, status: 400, error: "No active Auto Trader to switch." };
  const sub = await stripe.subscriptions.retrieve(found.addon.stripeSubscriptionId);
  const item = sub.items.data[0];
  if (!item) return { ok: false, status: 400, error: "No active Auto Trader to switch." };
  const interval: BillingInterval = item.price.recurring?.interval === "year" ? "year" : "month";
  const rule = yearlySwitchRule({ status: sub.status, interval, cancelAtPeriodEnd: sub.cancel_at_period_end });
  if (!rule.ok) return { ok: false, status: 400, error: rule.error };
  const { table } = await loadAutotraderPrices(stripe);
  const priceId = table[found.tier].year.priceId;
  if (!priceId) return { ok: false, status: 503, error: "Yearly billing isn't available right now." };
  try {
    const updated = await stripe.subscriptions.update(sub.id, {
      items: [{ id: item.id, price: priceId }],
      proration_behavior: rule.proration,
      ...(rule.chargesNow ? { payment_behavior: "error_if_incomplete" as const } : {}),
      metadata: { ...sub.metadata, autotraderTier: found.tier, interval: "year" },
      expand: ["latest_invoice"],
    });
    const inv = updated.latest_invoice;
    const charged = rule.chargesNow && inv && typeof inv === "object" ? inv.amount_paid : 0;
    logger.info({ userId, subscriptionId: sub.id, tier: found.tier, charged }, "[autotrader] switched to yearly");
    return { ok: true, charged };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.warn({ userId, subscriptionId: sub.id, err: message }, "[autotrader] switch to yearly failed");
    const card = (err as { type?: string })?.type === "StripeCardError";
    return { ok: false, status: card ? 402 : 500, error: card ? "Your card was declined, so you're still on monthly. Update your card and try again." : "Couldn't switch to yearly. Please try again." };
  }
}
