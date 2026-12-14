# Stripe Production Domain Test-Mode E2E Runbook

Purpose: verify end-to-end purchase and webhook processing for Signals, Mentorship, and Membership on the production domain using Stripe test mode.

## Scope

- Web checkout launch
- Stripe checkout completion
- Redirect success path
- Webhook delivery and signature validation
- Subscription persistence in database

## Safety rules

1. Use Stripe test mode keys and test webhook secret for this run.
2. Use dedicated tester accounts only.
3. Use one tester per plan to avoid cross-plan contamination.
4. Do not run this during a high-traffic window.

### Key labeling requirement

- Test secret keys must start with `sk_test_`.
- Test publishable keys must start with `pk_test_`.
- Live keys (`sk_live_`, `pk_live_`) must remain separate and unchanged during this run.

## Automated readiness gate

Before running manual checkout flows, run:

```bash
pnpm run verify:stripe:prod-test
```

This checks:

- `GET /healthz` and `GET /api/healthz` on production domain
- Railway origin `GET /healthz`
- `GET /api/news/feed` availability
- CORS preflight reachability for `POST /api/stripe/create-checkout`
- unauthenticated checkout route behavior (`401` expected)

Optional overrides:

```bash
APP_ORIGIN_TO_TEST=https://wickbetts.com \
RAILWAY_ORIGIN_TO_TEST=https://wickbettsapp-production.up.railway.app \
pnpm run verify:stripe:prod-test
```

## Preflight

1. Confirm deployed frontend includes all three checkout actions.
2. Confirm Railway variables are set for this test window:
   - STRIPE_SECRET_KEY set to test key
   - STRIPE_WEBHOOK_SECRET set to test webhook secret for production-domain test endpoint
   - STRIPE_PRICE_SIGNALS set to test price id
   - STRIPE_PRICE_MENTORSHIP set to test price id
   - STRIPE_PRICE_MEMBERSHIP set to test price id
   - STRIPE_PRICE_AUTOTRADER set to the test-mode Auto Trader product or price id (prod_ or price_)
   - APP_ORIGIN set to https://wickbetts.com
3. Confirm Stripe test-mode webhook endpoint URL is:
   - https://wickbetts.com/api/stripe/webhook
4. Confirm webhook events include:
   - customer.subscription.created
   - customer.subscription.updated
   - customer.subscription.deleted
5. Confirm the latest DB migration is applied, including membership plan enum support and 0047 (autotrader plan).

## Test data

Use three accounts:

- signals-tester@yourdomain
- mentorship-tester@yourdomain
- membership-tester@yourdomain

Use Stripe test card:

- 4242 4242 4242 4242
- Any future expiry
- Any CVC
- Any postal code

## Execution steps

### Run A: Signals

1. Sign in as signals-tester@yourdomain on https://wickbetts.com.
2. Start checkout for Signals.
3. Complete Stripe checkout with test card.
4. Verify browser returns to site with checkout success.
5. Verify app grants access.

### Run B: Mentorship

1. Sign in as mentorship-tester@yourdomain on https://wickbetts.com.
2. Start checkout for Mentorship.
3. Complete Stripe checkout with test card.
4. Verify browser returns to site with checkout success.
5. Verify app grants access.

### Run C: Membership

1. Sign in as membership-tester@yourdomain on https://wickbetts.com.
2. Start checkout for Membership.
3. Complete Stripe checkout with test card.
4. Verify browser returns to site with checkout success.
5. Verify app grants access.

### Run D: Auto Trader add-on (unpaid path first)

The Auto Trader is an add-on: it needs a base plan (Membership $50, Signals or
Mentorship) plus its own subscription (STRIPE_PRICE_AUTOTRADER). AI-builder
credits are separate one-time purchases. The server enforces all of it
(lib/autotraderAccess.ts); the app explains it at /autotrader.

1. Fresh account, no subscription (autotrader-tester@yourdomain). Home shows one "Auto Trader" card. Open it:
   - Bot World shows the member's plain bot (guest view) and the tag says LOCKED.
   - The paywall says "Put your bot to work" with the three plan buttons (step 1 not ticked).
   - `GET /api/members/me` → `access.reason: "no_base"`; `GET /api/members/strategies` → 403 `AUTOTRADER_REQUIRED`.
   - `POST /api/stripe/create-checkout {"plan":"autotrader"}` → 409 `BASE_PLAN_REQUIRED`.
2. Buy Membership with the test card. Back on /autotrader: step 1 is ticked, the button reads "Add the Auto Trader · $X/mo" (price from Stripe), reason `no_addon`.
   - If the page says checkout "isn't switched on in this environment", STRIPE_SECRET_KEY or STRIPE_PRICE_AUTOTRADER is missing.
3. Add the Auto Trader with the test card. Back on /autotrader: tag SETUP, then answer the questions and sign the agreement → tag ON, Orders / Strategies / Credits, Bot look, and the "Auto Trader add-on" billing card.
   - Profile still shows Membership as the plan (the add-on is never the main subscription).
4. Credits: buy a pack from the Credits tab (test card). Credits appear after the webhook.
5. Cancel just the add-on from its card ("Cancel the add-on", tap twice): it shows "Ends <date>. Your plan stays active." "Keep the Auto Trader" undoes it.
6. Cancel the base plan from Profile: the add-on is set to end at the same time (response `addonAlsoCancelled: true`).
7. Lapse check: in the Stripe test dashboard cancel the add-on immediately → /autotrader shows "Your Auto Trader has paused" with "Restart the Auto Trader"; the bot stops proposing (open paper positions still run to their stop/target).
8. ASHHEAD holder: link a wallet holding an ASHHEAD → Bot World shows one character per ASHHEAD (displayed one trades); changing the displayed ASHHEAD or the plain colors updates Bot World.
9. Admin account: /autotrader shows the admin console card; admins always have access.
10. Front page: the plan table has the "Auto Trader & Bot World · + add-on" row and the add-on card; the website plans section has the Auto Trader card with the Stripe price.

Repeat in live mode only as a configuration check: the add-on button opens Stripe checkout with the live Auto Trader price. Close checkout without paying.

## Verification checklist

For each run, capture all of the following:

1. Stripe checkout session id
2. Stripe subscription id
3. Webhook event id for customer.subscription.created
4. Webhook delivery status is 2xx
5. Server logs include webhook received entry
6. Subscriptions table row exists with expected plan and active or trialing status

Database verification query:

SELECT u.email,
       s.plan,
       s.status,
       s.stripe_subscription_id,
       s.current_period_end,
       s.updated_at
FROM subscriptions s
JOIN users u ON u.id = s.user_id
WHERE u.email IN (
  'signals-tester@yourdomain',
  'mentorship-tester@yourdomain',
  'membership-tester@yourdomain'
)
ORDER BY s.updated_at DESC;

Expected result:

- One row per tester
- plan matches the purchased plan
- status is active or trialing
- stripe_subscription_id is populated

## Evidence log template

Record one row per run:

- Plan:
- Tester email:
- Checkout session id:
- Subscription id:
- Webhook event id:
- Webhook delivery status:
- DB row verified:
- Notes:

## Failure triage

If checkout fails:

1. Confirm STRIPE_SECRET_KEY is test mode key in Railway.
2. Confirm selected plan price id exists in test mode and is active.

If webhook fails:

1. Confirm webhook endpoint path is exactly /api/stripe/webhook.
2. Confirm STRIPE_WEBHOOK_SECRET matches the test endpoint signing secret.
3. Confirm event types include subscription created and updated.

If DB row missing:

1. Confirm migration adding membership enum value is applied.
2. Confirm webhook logs show event receipt and no insert errors.

## After test run

1. Export evidence to release notes or deployment log.
2. Cancel test subscriptions in Stripe test mode.
3. If this window changed runtime keys, restore prior production key policy immediately.
