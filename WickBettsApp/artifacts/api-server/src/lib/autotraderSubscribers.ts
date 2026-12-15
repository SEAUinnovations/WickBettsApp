// Admin view of Auto Trader subscribers, read live from Stripe (the six
// autotrader_* prices) and matched to members by Stripe customer id.
import type Stripe from "stripe";
import { inArray } from "drizzle-orm";
import { db, usersTable } from "./db.js";
import { getStripe } from "./stripeClient.js";
import { parseLookupKey } from "./autotraderPricing.js";

export interface SubscriberRow {
  subscriptionId: string;
  customerId: string;
  userId: string | null;
  email: string | null;
  name: string | null;
  status: string;
  tier: string | null;
  interval: "month" | "year" | null;
  amountCents: number;
  currency: string;
  trialEnd: string | null;
  renewsAt: string | null;
  cancelAtPeriodEnd: boolean;
  createdAt: string;
}

export interface SubscriberSummary {
  total: number;
  active: number;
  trialing: number;
  pastDue: number;
  cancelling: number;
  /** Monthly recurring revenue from paying subscribers (yearly / 12), in cents. */
  mrrCents: number;
  /** What trials would add to MRR if all of them convert, in cents. */
  trialMrrCents: number;
}

const monthly = (r: SubscriberRow) => (r.interval === "year" ? Math.round(r.amountCents / 12) : r.amountCents);

/** Counts and MRR. Pure, for tests. Canceled and incomplete rows count in total only. */
export function summarizeSubscribers(rows: SubscriberRow[]): SubscriberSummary {
  const s: SubscriberSummary = { total: rows.length, active: 0, trialing: 0, pastDue: 0, cancelling: 0, mrrCents: 0, trialMrrCents: 0 };
  for (const r of rows) {
    if (r.status === "active") {
      s.active++;
      if (!r.cancelAtPeriodEnd) s.mrrCents += monthly(r);
    } else if (r.status === "trialing") {
      s.trialing++;
      if (!r.cancelAtPeriodEnd) s.trialMrrCents += monthly(r);
    } else if (r.status === "past_due" || r.status === "unpaid") s.pastDue++;
    if (r.cancelAtPeriodEnd && (r.status === "active" || r.status === "trialing")) s.cancelling++;
  }
  return s;
}

const iso = (sec: number | null | undefined) => (sec ? new Date(sec * 1000).toISOString() : null);

/** One row from a Stripe subscription, or null when it isn't an Auto Trader subscription. */
export function subscriberRow(sub: Stripe.Subscription): Omit<SubscriberRow, "userId" | "email" | "name"> | null {
  const item = sub.items.data.find((i) => parseLookupKey(i.price.lookup_key ?? null) || i.price.lookup_key?.startsWith("autotrader_"));
  if (!item) return null;
  const key = parseLookupKey(item.price.lookup_key ?? null);
  return {
    subscriptionId: sub.id,
    customerId: typeof sub.customer === "string" ? sub.customer : sub.customer.id,
    status: sub.status,
    tier: key?.tier ?? null,
    interval: key?.interval ?? (item.price.recurring?.interval === "year" ? "year" : item.price.recurring?.interval === "month" ? "month" : null),
    amountCents: item.price.unit_amount ?? 0,
    currency: item.price.currency,
    trialEnd: iso(sub.trial_end),
    renewsAt: iso((item as unknown as { current_period_end?: number }).current_period_end),
    cancelAtPeriodEnd: sub.cancel_at_period_end,
    createdAt: new Date(sub.created * 1000).toISOString(),
  };
}

/** Every Auto Trader subscription in Stripe (up to 1,000), newest first, with the member. */
export async function listAutotraderSubscribers(stripe: Stripe | null = getStripe()): Promise<{ configured: boolean; rows: SubscriberRow[]; summary: SubscriberSummary }> {
  if (!stripe) return { configured: false, rows: [], summary: summarizeSubscribers([]) };
  const base: Omit<SubscriberRow, "userId" | "email" | "name">[] = [];
  for await (const sub of stripe.subscriptions.list({ status: "all", limit: 100, expand: ["data.items.data.price"] })) {
    const row = subscriberRow(sub);
    if (row) base.push(row);
    if (base.length >= 1000) break;
  }
  const customerIds = [...new Set(base.map((r) => r.customerId))];
  type Member = { id: string; email: string | null; name: string | null; customerId: string | null };
  const users: Member[] = customerIds.length
    ? await db.select({ id: usersTable.id, email: usersTable.email, name: usersTable.name, customerId: usersTable.stripeCustomerId }).from(usersTable).where(inArray(usersTable.stripeCustomerId, customerIds))
    : [];
  const byCustomer = new Map<string | null, Member>(users.map((u: Member) => [u.customerId, u]));
  const rows = base
    .map((r) => {
      const u = byCustomer.get(r.customerId);
      return { ...r, userId: u?.id ?? null, email: u?.email ?? null, name: u?.name ?? null };
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return { configured: true, rows, summary: summarizeSubscribers(rows) };
}
