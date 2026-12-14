/**
 * Auto Trader pricing (docs: claude/auto-trader-addon.md in the project).
 *
 * The price depends on the member's base plan. The discount stops at Signals:
 *   no base plan (standalone)   $198/mo   $1,980/yr
 *   Membership                   $99/mo     $990/yr
 *   Signals or Mentorship        $79/mo     $790/yr
 * No market data fee: we don't resell data. Members get real-time prices
 * through their own broker; otherwise the GenesisFX / OANDA prices are used.
 *
 * In Stripe there is ONE product with six prices, each found by its lookup key
 * autotrader_<tier>_<interval> (scripts/stripe-setup-autotrader.mjs creates
 * them). STRIPE_PRICE_AUTOTRADER = the product id is optional; it lets
 * subscriptions made in the dashboard map to the Auto Trader.
 * First-time buyers get a 14-day free trial (bots are paper-only until they
 * pass their evaluation, so the trial is paper testing).
 *
 * When the base plan changes (bought, upgraded, ended), the Auto Trader moves
 * to the matching price from its next renewal, no proration
 * (autotraderBilling.ts). This file is pure (autotraderPricing.test.ts).
 */
export type AutotraderTier = "standalone" | "membership" | "signals";
export type BillingInterval = "month" | "year";

export const AUTOTRADER_TIERS: readonly AutotraderTier[] = ["standalone", "membership", "signals"];
export const BILLING_INTERVALS: readonly BillingInterval[] = ["month", "year"];
export const AUTOTRADER_TRIAL_DAYS = 14;

/** Cents, for creating the Stripe prices and as the fallback shown when Stripe can't be read. */
export const AUTOTRADER_LIST_PRICES: Record<AutotraderTier, Record<BillingInterval, number>> = {
  standalone: { month: 19800, year: 198000 },
  membership: { month: 9900, year: 99000 },
  signals: { month: 7900, year: 79000 },
};

export const lookupKeyFor = (tier: AutotraderTier, interval: BillingInterval) => `autotrader_${tier}_${interval}`;

export function parseLookupKey(key: string | null | undefined): { tier: AutotraderTier; interval: BillingInterval } | null {
  const m = /^autotrader_(standalone|membership|signals)_(month|year)$/.exec(key ?? "");
  return m ? { tier: m[1] as AutotraderTier, interval: m[2] as BillingInterval } : null;
}

/** Which price a member pays, from their live base plan (null = none). Mentorship gets the Signals price. */
export function tierForBasePlan(basePlan: string | null | undefined): AutotraderTier {
  if (basePlan === "signals" || basePlan === "mentorship") return "signals";
  if (basePlan === "membership") return "membership";
  return "standalone";
}

export const parseInterval = (v: unknown): BillingInterval => (v === "year" ? "year" : "month");

export type TierPrice = { priceId: string | null; unitAmount: number; currency: string; interval: BillingInterval };
export type PriceTable = Record<AutotraderTier, Record<BillingInterval, TierPrice>>;

/** The list prices, with no Stripe ids (used when Stripe isn't set up or can't be read). */
export function fallbackTable(): PriceTable {
  const t = {} as PriceTable;
  for (const tier of AUTOTRADER_TIERS) {
    t[tier] = {} as Record<BillingInterval, TierPrice>;
    for (const interval of BILLING_INTERVALS) t[tier][interval] = { priceId: null, unitAmount: AUTOTRADER_LIST_PRICES[tier][interval], currency: "usd", interval };
  }
  return t;
}
