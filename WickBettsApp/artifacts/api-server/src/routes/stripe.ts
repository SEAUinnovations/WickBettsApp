import { Router, type Request, type Response } from "express";
import type Stripe from "stripe";
import { db, usersTable, subscriptionsTable } from "../lib/db.js";
import { eq, sql } from "drizzle-orm";
import { randomUUID } from "crypto";
import { logger } from "../lib/logger.js";
import { creditPricing, creditPurchase, reverseCreditPurchase } from "../services/members/credits.js";
import { requireAuth } from "../middlewares/requireAuth.js";
import { pickPrimarySubscription } from "../lib/subscriptionUtils.js";
import { autotraderAccess, liveBase } from "../lib/autotraderAccess.js";
import { getStripe, resolvePriceId, PRICE_SIGNALS, PRICE_AUTOTRADER, PRICE_MENTORSHIP, PRICE_MEMBERSHIP } from "../lib/stripeClient.js";
import { AUTOTRADER_TRIAL_DAYS, parseInterval, tierForBasePlan, type AutotraderTier, type PriceTable } from "../lib/autotraderPricing.js";
import { autotraderYearlyQuote, loadAutotraderPrices, switchAutotraderToYearly, syncAutotraderTier } from "../lib/autotraderBilling.js";
import { checkoutReturnUrls, portalReturnUrl } from "../lib/checkoutUrls.js";
import { onPaymentFailed, onTrialWillEnd } from "../lib/billingEmails.js";
import { syncSubscriptionsFromStripe, resolvePlanForSubscription, type ProductPlan } from "../lib/subscriptionSync.js";
import { maybeRecordReferralConversion, clawBackReferralIfAny, ensureAmbassadorCoupon, applyAmbassadorRewardIfEligible } from "../lib/referrals.js";

const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET;

// Trade review credits are a fixed $2.50 one-time add-on, not a
// subscription plan — built with Stripe's inline `price_data` rather than
// a pre-created Price/Product ID (like PRICE_SIGNALS etc. above) since the
// amount is fixed and doesn't need catalog management or another env var
// for ops to configure. See docs/adr/0003-trade-review-ai-provider.md.
const TRADE_REVIEW_CREDIT_PRICE_CENTS = 250;

const ALLOWED_PLANS: ProductPlan[] = ["signals", "mentorship", "membership", "autotrader"];

function resolveAppOrigin(): string {
  const configured = process.env.APP_ORIGIN?.trim();
  if (configured) {
    return configured.replace(/\/$/, "");
  }

  const replitDomain = process.env.REPLIT_DEV_DOMAIN?.trim();
  if (replitDomain) {
    return `https://${replitDomain}`;
  }

  return "http://localhost:3000";
}

const router = Router();

/** The STRIPE_PRICE_* value configured for a plan (undefined = not set up in this environment). */
export function priceEnvFor(plan: ProductPlan): string | undefined {
  return plan === "mentorship" ? PRICE_MENTORSHIP : plan === "membership" ? PRICE_MEMBERSHIP : plan === "autotrader" ? PRICE_AUTOTRADER : PRICE_SIGNALS;
}

/**
 * Which subscription a cancel / resume acts on: the Auto Trader add-on when the
 * body says { plan: "autotrader" }, otherwise the member's main plan.
 */
export function pickTarget<S extends { plan: string; updatedAt?: Date | string | null }>(subs: S[], body: unknown): S | null {
  if ((body as { plan?: unknown } | undefined)?.plan === "autotrader") {
    return [...subs].filter((s) => s.plan === "autotrader").sort((a, b) => new Date(b.updatedAt ?? 0).getTime() - new Date(a.updatedAt ?? 0).getTime())[0] ?? null;
  }
  return pickPrimarySubscription(subs as never) as S | null;
}

// ── GET /api/stripe/addon-price ───────────────────────────────────────────────
// Public: the Auto Trader's prices from Stripe for the plan table and the
// paywall. `tiers` has every price (standalone / membership / signals, monthly
// and yearly); `autotrader` is the Membership monthly price, kept for older
// app builds. `ready` is false when the prices aren't set up in this
// environment (checkout is then off). Prices are cached for 10 minutes.
export function publicPriceTable(table: PriceTable) {
  const out = {} as Record<AutotraderTier, Record<"month" | "year", { unitAmount: number; currency: string; interval: string }>>;
  for (const [tier, byInterval] of Object.entries(table) as [AutotraderTier, PriceTable[AutotraderTier]][]) {
    out[tier] = {
      month: { unitAmount: byInterval.month.unitAmount, currency: byInterval.month.currency, interval: "month" },
      year: { unitAmount: byInterval.year.unitAmount, currency: byInterval.year.currency, interval: "year" },
    };
  }
  return out;
}
router.get("/addon-price", async (_req: Request, res: Response) => {
  const { table, complete } = await loadAutotraderPrices();
  const m = table.membership.month;
  res.json({
    ready: complete,
    autotrader: complete ? { unitAmount: m.unitAmount, currency: m.currency, interval: "month" } : null,
    tiers: publicPriceTable(table),
    trialDays: AUTOTRADER_TRIAL_DAYS,
  });
});

/**
 * Why a member can't buy the Auto Trader right now, or null if they can. It can
 * be bought with or without a base plan (the base plan sets the price), but
 * not twice.
 */
export async function autotraderCheckoutBlock(userId: string): Promise<{ error: string; code: "ALREADY_ACTIVE" } | null> {
  const subs = await db.select().from(subscriptionsTable).where(eq(subscriptionsTable.userId, userId));
  if (autotraderAccess({ role: "member" }, subs).access) return { error: "Your Auto Trader is already active.", code: "ALREADY_ACTIVE" };
  return null;
}

/**
 * The Stripe price an Auto Trader checkout uses: the tier from the member's
 * live base plan and the interval they picked. First-time buyers (no Auto
 * Trader subscription ever) get the free trial.
 */
export async function autotraderCheckoutPrice(userId: string, interval: "month" | "year"): Promise<
  { ok: true; priceId: string; tier: AutotraderTier; interval: "month" | "year"; trialDays: number | null } | { ok: false; error: string }
> {
  const subs = await db.select().from(subscriptionsTable).where(eq(subscriptionsTable.userId, userId));
  const tier = tierForBasePlan(liveBase(subs)?.plan ?? null);
  const { table } = await loadAutotraderPrices();
  const priceId = table[tier][interval].priceId;
  if (!priceId) return { ok: false, error: `The Auto Trader ${tier} ${interval}ly price isn't set up in Stripe yet.` };
  const firstTime = !subs.some((s) => s.plan === "autotrader");
  return { ok: true, priceId, tier, interval, trialDays: firstTime ? AUTOTRADER_TRIAL_DAYS : null };
}

// ── POST /api/stripe/create-checkout ──────────────────────────────────────────
router.post("/create-checkout", requireAuth, async (req: Request, res: Response) => {
    const stripe = getStripe();
  if (!stripe) {
    res.status(503).json({ error: "Stripe is not configured. Add STRIPE_SECRET_KEY to proceed." });
    return;
  }

  const { plan } = req.body as { plan?: string };
  if (!plan || !ALLOWED_PLANS.includes(plan as ProductPlan)) {
    res.status(400).json({ error: `Invalid plan. Must be one of: ${ALLOWED_PLANS.join(", ")}` });
    return;
  }

  // The Auto Trader's prices are found by lookup key (lib/autotraderBilling.ts), not this variable.
  const configuredId = priceEnvFor(plan as ProductPlan);
  if (!configuredId && plan !== "autotrader") {
    res.status(503).json({ error: `Stripe price ID for plan "${plan}" is not set.` });
    return;
  }

  const user = req.dbUser!;
  const appOrigin = resolveAppOrigin();

  let autotrader: Extract<Awaited<ReturnType<typeof autotraderCheckoutPrice>>, { ok: true }> | null = null;
  if (plan === "autotrader") {
    const blocked = await autotraderCheckoutBlock(user.id);
    if (blocked) {
      res.status(409).json(blocked);
      return;
    }
    const picked = await autotraderCheckoutPrice(user.id, parseInterval((req.body as { interval?: unknown }).interval));
    if (!picked.ok) {
      res.status(503).json({ error: picked.error });
      return;
    }
    autotrader = picked;
  }

  try {
    const priceId = autotrader ? autotrader.priceId : await resolvePriceId(stripe, configuredId!);

    let customerId = user.stripeCustomerId;
    if (!customerId) {
      const customer = await stripe.customers.create({
        email: user.email,
        name: user.name,
        metadata: { userId: user.id },
      });
      customerId = customer.id;
      await db
        .update(usersTable)
        .set({ stripeCustomerId: customerId, updatedAt: new Date() })
        .where(eq(usersTable.id, user.id));
    }

    // Ambassador tier (docs/referral-program-plan.md): a referrer who has
    // crossed the referral cap gets a lifetime 50% off Membership. If they
    // earned that status before ever subscribing to Membership, this is
    // where it actually gets applied — applyAmbassadorRewardIfEligible
    // (called from the webhook/scheduler) can only attach the discount to
    // an *existing* Membership subscription, so a brand-new checkout needs
    // its own attach point here.
    let discounts: Stripe.Checkout.SessionCreateParams.Discount[] | undefined;
    if (plan === "membership" && user.referralTier === "ambassador") {
      const coupon = await ensureAmbassadorCoupon(stripe);
      discounts = [{ coupon: coupon.id }];
    }

    const returnUrls = checkoutReturnUrls(appOrigin, plan as ProductPlan, (req.body as { fromApp?: unknown }).fromApp === true);
    const session = await stripe.checkout.sessions.create({
      mode: "subscription",
      customer: customerId,
      line_items: [{ price: priceId, quantity: 1 }],
      ...(discounts ? { discounts } : {}),
      subscription_data: {
        metadata: {
          userId: user.id,
          plan: plan as ProductPlan,
          ...(autotrader ? { autotraderTier: autotrader.tier, interval: autotrader.interval } : {}),
        },
        ...(autotrader?.trialDays ? { trial_period_days: autotrader.trialDays } : {}),
      },
      success_url: returnUrls.success,
      cancel_url: returnUrls.cancel,
    });
    if (!session.url) {
      res.status(500).json({ error: "Stripe did not return a checkout URL" });
      return;
    }
    res.json({ url: session.url });
  } catch (err) {
    logger.error(err, "Stripe checkout creation failed");
    const message = err instanceof Error ? err.message : "Failed to create checkout session";
    // Surface price-misconfiguration errors distinctly so they're actionable
    // from the client instead of a generic "something went wrong".
    const isConfigError = message.includes("No active Stripe price found") || message.includes("No such price");
    res.status(isConfigError ? 503 : 500).json({ error: isConfigError ? message : "Failed to create checkout session" });
  }
});

// ── POST /api/stripe/trade-review-credit-checkout ─────────────────────────────
// One-time $2.50 purchase for a single extra Review My Trade credit, used
// once a member exhausts their 4 free reviews for the rolling week (see
// routes/tradeReviews.ts). Separate from create-checkout above because this
// is `mode: "payment"` (a single charge), not `mode: "subscription"`.
router.post("/trade-review-credit-checkout", requireAuth, async (req: Request, res: Response) => {
  const stripe = getStripe();
  if (!stripe) {
    res.status(503).json({ error: "Stripe is not configured. Add STRIPE_SECRET_KEY to proceed." });
    return;
  }

  const user = req.dbUser!;
  const appOrigin = resolveAppOrigin();

  try {
    let customerId = user.stripeCustomerId;
    if (!customerId) {
      const customer = await stripe.customers.create({
        email: user.email,
        name: user.name,
        metadata: { userId: user.id },
      });
      customerId = customer.id;
      await db
        .update(usersTable)
        .set({ stripeCustomerId: customerId, updatedAt: new Date() })
        .where(eq(usersTable.id, user.id));
    }

    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      customer: customerId,
      line_items: [
        {
          price_data: {
            currency: "usd",
            unit_amount: TRADE_REVIEW_CREDIT_PRICE_CENTS,
            product_data: {
              name: "Wick Betts — Extra Trade Review",
              description: "One additional Review My Trade submission beyond your weekly free 4.",
            },
          },
          quantity: 1,
        },
      ],
      // Set at both the Session and PaymentIntent level: the webhook
      // handler reads it off `checkout.session.completed`'s session object,
      // but keeping it on the PaymentIntent too means it's still
      // recoverable from the Stripe dashboard/API if that event is ever
      // missed and someone has to reconcile a charge by hand.
      metadata: { userId: user.id, type: "trade_review_credit" },
      payment_intent_data: {
        metadata: { userId: user.id, type: "trade_review_credit" },
      },
      success_url: `${appOrigin}/?checkout=success`,
      cancel_url: `${appOrigin}/?checkout=cancelled`,
    });
    if (!session.url) {
      res.status(500).json({ error: "Stripe did not return a checkout URL" });
      return;
    }
    res.json({ url: session.url });
  } catch (err) {
    logger.error(err, "Trade review credit checkout creation failed");
    res.status(500).json({ error: "Failed to start checkout. Please try again." });
  }
});

// ── POST /api/stripe/member-credits-checkout ──────────────────────────────────
// One-time purchase of an AI lane-builder credit pack (services/members/credits.ts).
// Pack sizes and prices come from MEMBER_CREDIT_PACKS; credits are added by the
// webhook below, once per checkout session.
router.post("/member-credits-checkout", requireAuth, async (req: Request, res: Response) => {
  const stripe = getStripe();
  if (!stripe) {
    res.status(503).json({ error: "Stripe is not configured. Add STRIPE_SECRET_KEY to proceed." });
    return;
  }
  {
    const subs = await db.select().from(subscriptionsTable).where(eq(subscriptionsTable.userId, req.dbUser!.id));
    if (!autotraderAccess(req.dbUser!, subs).access) {
      res.status(403).json({ error: "Credits are for Auto Trader members. Add the Auto Trader to your plan first.", code: "AUTOTRADER_REQUIRED" });
      return;
    }
  }
  const packId = (req.body as Record<string, unknown> | undefined)?.packId;
  const pack = creditPricing().packs.find((p) => p.id === packId);
  if (!pack) {
    res.status(400).json({ error: "Pick a credit pack" });
    return;
  }
  const user = req.dbUser!;
  const appOrigin = resolveAppOrigin();
  try {
    let customerId = user.stripeCustomerId;
    if (!customerId) {
      const customer = await stripe.customers.create({ email: user.email, name: user.name, metadata: { userId: user.id } });
      customerId = customer.id;
      await db.update(usersTable).set({ stripeCustomerId: customerId, updatedAt: new Date() }).where(eq(usersTable.id, user.id));
    }
    const metadata = { userId: user.id, type: "member_credits", packId: pack.id, credits: String(pack.credits) };
    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      customer: customerId,
      line_items: [
        {
          price_data: {
            currency: "usd",
            unit_amount: pack.usdCents,
            product_data: {
              name: `Wick Betts — ${pack.credits} AI lane builder credits`,
              description: "Credits for the AI lane builder (create and edit your own lanes). Non-refundable once used.",
            },
          },
          quantity: 1,
        },
      ],
      metadata,
      payment_intent_data: { metadata },
      success_url: `${appOrigin}/member-bot?credits=success`,
      cancel_url: `${appOrigin}/member-bot?credits=cancelled`,
    });
    if (!session.url) {
      res.status(500).json({ error: "Stripe did not return a checkout URL" });
      return;
    }
    res.json({ url: session.url });
  } catch (err) {
    logger.error(err, "Member credits checkout creation failed");
    res.status(500).json({ error: "Failed to start checkout. Please try again." });
  }
});

// ── POST /api/stripe/create-portal ────────────────────────────────────────────
router.post(
  "/create-portal",
  requireAuth,
  async (req: Request, res: Response) => {
    const stripe = getStripe();
  if (!stripe) {
    res.status(503).json({ error: "Stripe is not configured." });
    return;
  }
  const user = req.dbUser!;
  if (!user.stripeCustomerId) {
    res.status(400).json({ error: "No Stripe customer found for this account." });
    return;
  }
  const appOrigin = resolveAppOrigin();
  try {
    const session = await stripe.billingPortal.sessions.create({
      customer: user.stripeCustomerId,
      return_url: portalReturnUrl(appOrigin, (req.body as { returnPath?: unknown } | undefined)?.returnPath, (req.body as { fromApp?: unknown } | undefined)?.fromApp === true),
    });
    res.json({ url: session.url });
  } catch (err) {
    logger.error(err, "Stripe portal creation failed");
    res.status(500).json({ error: "Failed to create billing portal" });
  }
});

// ── POST /api/stripe/cancel-subscription ───────────────────────────────────────
// Cancels the member's current subscription at the end of the paid period —
// they keep access until then, matching standard SaaS cancellation UX and
// avoiding an accidental-tap refund conversation. Explicit in-app action
// (rather than relying solely on the Stripe portal) so cancellation always
// works regardless of how the portal is configured in the Stripe dashboard.
router.post("/cancel-subscription", requireAuth, async (req: Request, res: Response) => {
  const stripe = getStripe();
  if (!stripe) {
    res.status(503).json({ error: "Stripe is not configured." });
    return;
  }
  const user = req.dbUser!;
  try {
    const subs = await db.select().from(subscriptionsTable).where(eq(subscriptionsTable.userId, user.id));
    const current = pickTarget(subs, req.body);
    if (!current || (current.status !== "active" && current.status !== "trialing" && current.status !== "past_due")) {
      res.status(400).json({ error: "No active subscription to cancel." });
      return;
    }

    const updated = await stripe.subscriptions.update(current.stripeSubscriptionId, {
      cancel_at_period_end: true,
    });

    // Update immediately rather than waiting on the webhook round-trip so
    // the UI reflects the cancellation right away; the webhook will confirm
    // the same state moments later and is the source of truth going forward.
    const periodEnd = updated.items.data[0]?.current_period_end
      ? new Date((updated.items.data[0].current_period_end as unknown as number) * 1000)
      : current.currentPeriodEnd;
    await db
      .update(subscriptionsTable)
      .set({ cancelAtPeriodEnd: "true", currentPeriodEnd: periodEnd, updatedAt: new Date() } as object)
      .where(eq(subscriptionsTable.id, current.id));

    logger.info({ userId: user.id, subscriptionId: current.stripeSubscriptionId }, "Subscription cancelled at period end");

    // The Auto Trader keeps running without a base plan. Once the base plan
    // actually ends, the webhook moves it to the no-membership price from its
    // next renewal (lib/autotraderBilling.ts syncAutotraderTier).
    const autotraderContinues =
      current.plan !== "autotrader" && subs.some((x) => x.plan === "autotrader" && x.cancelAtPeriodEnd !== "true" && ["active", "trialing", "past_due"].includes(x.status));
    res.json({
      ok: true,
      cancelAtPeriodEnd: true,
      currentPeriodEnd: periodEnd,
      addonAlsoCancelled: false,
      autotraderContinues,
      ...(autotraderContinues ? { note: "Your Auto Trader stays on. After your plan ends it renews at the no-membership price. Cancel it separately if you want to stop it too." } : {}),
    });
  } catch (err) {
    logger.error(err, "Stripe subscription cancellation failed");
    res.status(500).json({ error: "Failed to cancel subscription. Please try again." });
  }
});

// ── POST /api/stripe/resume-subscription ───────────────────────────────────────
// Undoes a pending cancel_at_period_end — lets a member who changes their
// mind keep their subscription without having to re-subscribe from scratch.
router.post("/resume-subscription", requireAuth, async (req: Request, res: Response) => {
  const stripe = getStripe();
  if (!stripe) {
    res.status(503).json({ error: "Stripe is not configured." });
    return;
  }
  const user = req.dbUser!;
  try {
    const subs = await db.select().from(subscriptionsTable).where(eq(subscriptionsTable.userId, user.id));
    const current = pickTarget(subs, req.body);
    if (!current || current.cancelAtPeriodEnd !== "true") {
      res.status(400).json({ error: "No pending cancellation to undo." });
      return;
    }

    await stripe.subscriptions.update(current.stripeSubscriptionId, { cancel_at_period_end: false });
    await db
      .update(subscriptionsTable)
      .set({ cancelAtPeriodEnd: "false", updatedAt: new Date() } as object)
      .where(eq(subscriptionsTable.id, current.id));

    logger.info({ userId: user.id, subscriptionId: current.stripeSubscriptionId }, "Subscription cancellation reversed");
    res.json({ ok: true, cancelAtPeriodEnd: false });
  } catch (err) {
    logger.error(err, "Stripe subscription resume failed");
    res.status(500).json({ error: "Failed to resume subscription. Please try again." });
  }
});

// ── Auto Trader: switch from monthly to yearly ────────────────────────────────
// Done in the app, not the Stripe billing page: the billing page would offer
// every Auto Trader price, including tiers the member doesn't qualify for.
router.get("/autotrader/yearly-quote", requireAuth, async (req: Request, res: Response) => {
  try {
    res.json(await autotraderYearlyQuote(req.dbUser!.id));
  } catch (err) {
    logger.error(err, "Auto Trader yearly quote failed");
    res.status(500).json({ error: "Couldn't load the yearly price." });
  }
});

router.post("/autotrader/switch-to-yearly", requireAuth, async (req: Request, res: Response) => {
  const r = await switchAutotraderToYearly(req.dbUser!.id);
  if (!r.ok) {
    res.status(r.status).json({ error: r.error });
    return;
  }
  res.json({ ok: true, charged: r.charged });
});

// ── POST /api/stripe/webhook ───────────────────────────────────────────────────
router.post(
  "/webhook",
  async (req: Request, res: Response) => {
    const stripe = getStripe();
    if (!stripe || !STRIPE_WEBHOOK_SECRET) {
      res.status(400).json({ error: "Stripe webhook not configured" });
      return;
    }

    const sig = req.headers["stripe-signature"] as string;
    let event: Stripe.Event;

    try {
      event = stripe.webhooks.constructEvent(
        (req as Request & { rawBody?: Buffer }).rawBody ?? req.body,
        sig,
        STRIPE_WEBHOOK_SECRET
      );
    } catch (err) {
      logger.warn("Stripe webhook signature failed");
      res.status(400).json({ error: "Webhook signature verification failed" });
      return;
    }

    try {
      logger.info({ eventType: event.type, eventId: event.id }, "Stripe webhook received");
      switch (event.type) {
        case "customer.subscription.created":
        case "customer.subscription.updated": {
          const sub = event.data.object as Stripe.Subscription;
          let userId = sub.metadata?.userId;
          const plan = resolvePlanForSubscription(sub);
          if (!userId) {
            // No metadata.userId — most likely a subscription added or
            // edited directly in the Stripe dashboard (e.g. to test a
            // member account) rather than through our own
            // /create-checkout flow, so it never got stamped. Fall back to
            // matching by Stripe customer ID so it still syncs instead of
            // silently being dropped, which used to leave the app showing
            // the paywall even though Stripe had an active subscription.
            const customerId = sub.customer as string;
            const owner = await db
              .select({ id: usersTable.id })
              .from(usersTable)
              .where(eq(usersTable.stripeCustomerId, customerId))
              .limit(1);
            userId = owner[0]?.id;
          }
          if (!userId) {
            logger.warn({ eventType: event.type, eventId: event.id, subscriptionId: sub.id }, "Webhook received subscription event with no userId in metadata and no matching Stripe customer — subscription state not updated");
            break;
          }

          const existing = await db
            .select()
            .from(subscriptionsTable)
            .where(eq(subscriptionsTable.stripeSubscriptionId, sub.id))
            .limit(1);

          const periodEnd = sub.items.data[0]?.current_period_end
            ? new Date((sub.items.data[0].current_period_end as unknown as number) * 1000)
            : null;

          const statusMap: Record<string, "active" | "past_due" | "canceled" | "trialing" | "incomplete"> = {
            active: "active",
            past_due: "past_due",
            canceled: "canceled",
            trialing: "trialing",
            incomplete: "incomplete",
            incomplete_expired: "canceled",
            unpaid: "past_due",
          };
          const status = statusMap[sub.status] ?? "incomplete";

          if (existing.length > 0) {
            await db
              .update(subscriptionsTable)
              .set({
                status,
                plan,
                currentPeriodEnd: periodEnd,
                // Was previously only written on insert — a member who
                // cancelled (or undid a cancellation) via the portal or the
                // in-app cancel button would never see that reflected here
                // on subsequent renewal/status webhooks.
                cancelAtPeriodEnd: sub.cancel_at_period_end ? "true" : "false",
                updatedAt: new Date(),
              } as object)
              .where(eq(subscriptionsTable.stripeSubscriptionId, sub.id));
          } else {
            await db.insert(subscriptionsTable).values({
              id: randomUUID(),
              userId,
              stripeSubscriptionId: sub.id,
              stripeCustomerId: sub.customer as string,
              plan,
              status,
              currentPeriodEnd: periodEnd,
              cancelAtPeriodEnd: sub.cancel_at_period_end ? "true" : "false",
            } as any);
          }

          // Referral program (docs/referral-program-plan.md): a brand-new
          // subscription that's already entitling means Stripe Checkout
          // already collected payment, so this is the conversion moment —
          // maybeRecordReferralConversion itself checks that this is the
          // user's first-ever subscription and that they were actually
          // referred by someone, so it's always safe to call here.
          // A base plan changed: the Auto Trader follows it to the matching price from its next renewal.
          if (plan !== "autotrader") await syncAutotraderTier(userId);

          if (event.type === "customer.subscription.created" && (status === "active" || status === "trialing")) {
            await maybeRecordReferralConversion(userId, sub.id);

            // Defense-in-depth: if this user already has Ambassador status
            // (e.g. granted from an earlier referral batch) and this new
            // subscription is Membership, make sure the lifetime discount
            // is actually attached — the usual attach points are
            // create-checkout (for a checkout they start after becoming an
            // Ambassador) and the reward scheduler (the moment they cross
            // the cap), but a subscription created outside either path
            // (e.g. directly in the Stripe dashboard) would otherwise miss it.
            if (plan === "membership") {
              const [maybeAmbassador] = await db
                .select({ referralTier: usersTable.referralTier })
                .from(usersTable)
                .where(eq(usersTable.id, userId))
                .limit(1);
              if (maybeAmbassador?.referralTier === "ambassador") {
                await applyAmbassadorRewardIfEligible(userId, stripe);
              }
            }
          }
          break;
        }
        case "customer.subscription.deleted": {
          const sub = event.data.object as Stripe.Subscription;
          await db
            .update(subscriptionsTable)
            .set({ status: "canceled", updatedAt: new Date() } as object)
            .where(eq(subscriptionsTable.stripeSubscriptionId, sub.id));
          // A base plan ended: the Auto Trader moves to the no-membership price from its next renewal.
          const [ended] = await db.select().from(subscriptionsTable).where(eq(subscriptionsTable.stripeSubscriptionId, sub.id)).limit(1);
          if (ended && ended.plan !== "autotrader") await syncAutotraderTier(ended.userId);
          break;
        }
        case "checkout.session.completed": {
          const session = event.data.object as Stripe.Checkout.Session;
          // Only the trade-review-credit flow uses mode: "payment" with this
          // metadata shape — subscription checkouts (create-checkout above)
          // are mode: "subscription" and handled entirely by the
          // customer.subscription.* cases, so this only fires for credits.
          if (session.mode === "payment" && session.metadata?.type === "trade_review_credit") {
            const userId = session.metadata.userId;
            if (!userId) {
              logger.warn({ sessionId: session.id }, "Trade review credit checkout completed with no userId in metadata");
              break;
            }
            await db
              .update(usersTable)
              .set({
                extraTradeReviewCredits: sql`${usersTable.extraTradeReviewCredits} + 1`,
                updatedAt: new Date(),
              } as object)
              .where(eq(usersTable.id, userId));
            logger.info({ userId, sessionId: session.id }, "Trade review credit purchased");
          }
          if (session.mode === "payment" && session.metadata?.type === "member_credits" && session.payment_status === "paid") {
            const userId = session.metadata.userId;
            const credits = Number(session.metadata.credits);
            if (!userId || !Number.isInteger(credits) || credits <= 0) {
              logger.warn({ sessionId: session.id }, "Member credits checkout completed with bad metadata");
              break;
            }
            const paymentIntentId = typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id ?? null;
            const added = await creditPurchase({ userId, credits, packId: session.metadata.packId ?? "", sessionId: session.id, paymentIntentId });
            logger.info({ userId, sessionId: session.id, credits, added }, "Member credits purchased");
          }
          break;
        }
        // Member billing emails (once per invoice / per trial).
        case "invoice.payment_failed":
          await onPaymentFailed(event.data.object as Stripe.Invoice);
          break;
        case "customer.subscription.trial_will_end":
          await onTrialWillEnd(event.data.object as Stripe.Subscription);
          break;
        // Referral clawback (docs/referral-program-plan.md): if the charge
        // behind a referred subscription's first payment is later refunded
        // or disputed, reverse any $5 credit already issued for it. Looked
        // up by Stripe customer ID rather than by charge/invoice, since we
        // already key referrals off `referredUserId`, not off a specific
        // charge — one lookup covers both event types identically.
        //
        // Note: these two event types must be enabled on the webhook
        // endpoint in the Stripe dashboard — `charge.refunded` and
        // `charge.dispute.created` are not part of this app's previous
        // event selection.
        case "charge.refunded":
        case "charge.dispute.created": {
          const charge = event.data.object as Stripe.Charge;
          const piId = typeof charge.payment_intent === "string" ? charge.payment_intent : charge.payment_intent?.id;
          if (piId) await reverseCreditPurchase(piId);
          const customerId = typeof charge.customer === "string" ? charge.customer : charge.customer?.id;
          if (customerId) {
            const [owner] = await db
              .select({ id: usersTable.id })
              .from(usersTable)
              .where(eq(usersTable.stripeCustomerId, customerId))
              .limit(1);
            if (owner) {
              await clawBackReferralIfAny(owner.id, stripe);
            }
          }
          break;
        }
        default:
          break;
      }
      res.json({ received: true });
    } catch (err) {
      logger.error(err, "Webhook handler error");
      res.status(500).json({ error: "Webhook handling failed" });
    }
  }
);

// ── GET /api/stripe/subscription ──────────────────────────────────────────────
// Note: the mobile client actually calls GET /api/auth/subscription (same
// logic, kept in sync via pickPrimarySubscription). This route is kept for
// any other consumer that hits /api/stripe/subscription directly.
router.get("/subscription", requireAuth, async (req: Request, res: Response) => {
  const user = req.dbUser!;
  // Reconcile against Stripe before answering — see lib/subscriptionSync.ts
  // for why the local table alone can be stale or missing a subscription
  // that was added/edited directly in Stripe (e.g. for testing).
  await syncSubscriptionsFromStripe(user);
  const subs = await db
    .select()
    .from(subscriptionsTable)
    .where(eq(subscriptionsTable.userId, user.id));

  res.json({ subscription: pickPrimarySubscription(subs) });
});

export default router;
