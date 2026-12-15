// Member billing emails: a failed payment and a trial about to end.
// Each email goes at most once per invoice / per trial (admin_alert_log claim),
// so Stripe's webhook retries never send it twice.
import type Stripe from "stripe";
import { eq } from "drizzle-orm";
import { db, subscriptionsTable, usersTable } from "./db.js";
import { logger } from "./logger.js";
import { claimOnce } from "../utils/adminAlerts.js";
import { escapeHtml, sendEmail, wrapHtml } from "../utils/emailNotifications.js";

export type BillingEmailKind = "payment_failed" | "trial_ending";

const PLAN_NAME: Record<string, string> = {
  autotrader: "Auto Trader",
  membership: "Membership",
  signals: "Signals",
  mentorship: "Mentorship",
};

const money = (cents: number, currency: string) =>
  currency.toLowerCase() === "usd" ? `$${(cents / 100).toFixed(cents % 100 ? 2 : 0)}` : `${(cents / 100).toFixed(2)} ${currency.toUpperCase()}`;
const day = (d: Date) => d.toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" });

/** Subject, HTML and text for one billing email. Pure, for tests. */
export function billingEmail(
  kind: BillingEmailKind,
  info: { name?: string | null; plan: string; amountCents?: number | null; currency?: string | null; date?: Date | null; nextAttempt?: Date | null },
): { subject: string; html: string; text: string; ctaPath: string } {
  const plan = PLAN_NAME[info.plan] ?? info.plan;
  const hi = info.name ? `Hi ${info.name.split(" ")[0]},` : "Hi,";
  const amount = info.amountCents != null ? money(info.amountCents, info.currency ?? "usd") : null;
  const ctaPath = info.plan === "autotrader" ? "/autotrader" : "/app/profile";
  let subject: string;
  let lines: string[];
  if (kind === "payment_failed") {
    subject = `Your ${plan} payment didn't go through`;
    lines = [
      hi,
      `We couldn't charge your card${amount ? ` ${amount}` : ""} for ${plan}.`,
      info.nextAttempt
        ? `Stripe will try again on ${day(info.nextAttempt)}. Update your card before then to keep everything running.`
        : "Update your card to keep everything running.",
      info.plan === "autotrader" ? "Your strategies and settings are kept; your bot picks back up as soon as the payment goes through." : "Your account and settings are kept.",
    ];
  } else {
    subject = `Your ${plan} free trial ends ${info.date ? day(info.date) : "soon"}`;
    lines = [
      hi,
      `Your free trial of ${plan} ends${info.date ? ` on ${day(info.date)}` : " in a few days"}.`,
      amount ? `After that you'll be charged ${amount} unless you cancel.` : "After that your subscription starts unless you cancel.",
      "To cancel, open Manage billing on the Auto Trader page. Nothing is charged if you cancel before the trial ends.",
    ];
  }
  const html = wrapHtml(
    subject,
    lines.map((l) => `<p style="margin:0 0 10px 0;">${escapeHtml(l)}</p>`).join(""),
    kind === "payment_failed" ? "Update my card" : "Manage billing",
    ctaPath,
    "You're receiving this because you have a Wick Betts subscription.",
  );
  return { subject, html, text: lines.join("\n\n"), ctaPath };
}

/** The subscription id on an invoice, across Stripe API versions. */
export function invoiceSubscriptionId(inv: Stripe.Invoice): string | null {
  const legacy = (inv as unknown as { subscription?: string | { id: string } | null }).subscription;
  if (legacy) return typeof legacy === "string" ? legacy : legacy.id;
  const parent = (inv as unknown as { parent?: { subscription_details?: { subscription?: string | { id: string } } } }).parent;
  const s = parent?.subscription_details?.subscription;
  return s ? (typeof s === "string" ? s : s.id) : null;
}

async function memberFor(stripeSubscriptionId: string) {
  const [sub] = await db.select().from(subscriptionsTable).where(eq(subscriptionsTable.stripeSubscriptionId, stripeSubscriptionId)).limit(1);
  if (!sub) return null;
  const [user] = await db.select().from(usersTable).where(eq(usersTable.id, sub.userId)).limit(1);
  return user?.email ? { sub, user } : null;
}

async function send(kind: BillingEmailKind, key: string, stripeSubscriptionId: string, info: Omit<Parameters<typeof billingEmail>[1], "plan" | "name">) {
  const found = await memberFor(stripeSubscriptionId);
  if (!found) return;
  if (!(await claimOnce(`billing:${kind}:${key}`, 30 * 24 * 3600_000))) return;
  const mail = billingEmail(kind, { ...info, plan: found.sub.plan, name: found.user.name });
  const r = await sendEmail({ to: found.user.email!, subject: mail.subject, html: mail.html, text: mail.text });
  logger.info({ kind, userId: found.user.id, ok: r.ok }, "[billing] member email");
}

/** invoice.payment_failed: one email per invoice. */
export async function onPaymentFailed(inv: Stripe.Invoice): Promise<void> {
  const subId = invoiceSubscriptionId(inv);
  if (!subId || !inv.id) return;
  await send("payment_failed", inv.id, subId, {
    amountCents: inv.amount_due,
    currency: inv.currency,
    nextAttempt: inv.next_payment_attempt ? new Date(inv.next_payment_attempt * 1000) : null,
  });
}

/** customer.subscription.trial_will_end (Stripe sends it 3 days before): one email per trial. */
export async function onTrialWillEnd(sub: Stripe.Subscription): Promise<void> {
  const price = sub.items.data[0]?.price;
  await send("trial_ending", `${sub.id}:${sub.trial_end ?? ""}`, sub.id, {
    amountCents: price?.unit_amount ?? null,
    currency: price?.currency ?? "usd",
    date: sub.trial_end ? new Date(sub.trial_end * 1000) : null,
  });
}
