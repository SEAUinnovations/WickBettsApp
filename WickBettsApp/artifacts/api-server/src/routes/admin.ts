import { Router, type Request, type Response } from "express";
import { db, usersTable, subscriptionsTable, supportTicketsTable, mentorshipBookingsTable, referralsTable } from "../lib/db.js";
import { eq, desc, inArray } from "drizzle-orm";
import { logger } from "../lib/logger.js";
import OpenAI from "openai";
import { requireAuth, requireAdmin, isBootstrapAdmin } from "../middlewares/requireAuth.js";
import { pickPrimarySubscription } from "../lib/subscriptionUtils.js";
import { aiRateLimit } from "../middlewares/rateLimit.js";
import { sendMentorshipRequestConfirmed, sendMentorshipDeclined } from "../utils/emailNotifications.js";
import { REFERRAL_HOLD_DAYS } from "../lib/referralConfig.js";
import { listAutotraderSubscribers } from "../lib/autotraderSubscribers.js";
import { signupFunnel } from "../lib/signupFunnel.js";
import { runSignalScan } from "../services/signalScanner.js";

const router = Router();

// Lazy-init OpenAI client (only when the key is present)
function getOpenAI(): OpenAI {
  if (!process.env.OPENAI_API_KEY) throw new Error("OPENAI_API_KEY not configured");
  return new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
}

// GET /api/admin/users — member roster, each row enriched with billing info
// so admins can see who's paying, what plan, and whether payment has lapsed
// without leaving the app or opening the Stripe dashboard.
router.get("/users", requireAuth, requireAdmin, async (_req, res) => {
  const users = await db
    .select({
      id: usersTable.id,
      email: usersTable.email,
      name: usersTable.name,
      avatarUrl: usersTable.avatarUrl,
      role: usersTable.role,
      stripeCustomerId: usersTable.stripeCustomerId,
      createdAt: usersTable.createdAt,
    })
    .from(usersTable)
    .orderBy(usersTable.createdAt);

  const allSubs = await db.select().from(subscriptionsTable);
  const subsByUser = new Map<string, typeof allSubs>();
  for (const sub of allSubs) {
    const list = subsByUser.get(sub.userId) ?? [];
    list.push(sub);
    subsByUser.set(sub.userId, list);
  }

  const enriched = users.map((u) => {
    const primary = pickPrimarySubscription(subsByUser.get(u.id) ?? []);
    return {
      ...u,
      hasStripeCustomer: !!u.stripeCustomerId,
      subscription: primary
        ? {
            plan: primary.plan,
            status: primary.status,
            currentPeriodEnd: primary.currentPeriodEnd,
            cancelAtPeriodEnd: primary.cancelAtPeriodEnd === "true",
          }
        : null,
    };
  });

  res.json({ users: enriched });
});

// PATCH /api/admin/users/:id/role — grant or revoke admin
router.patch("/users/:id/role", requireAuth, requireAdmin, async (req: Request, res: Response) => {
  const id = String(req.params.id);
  const { role } = req.body as { role: "admin" | "member" };
  if (!["admin", "member"].includes(role)) {
    res.status(400).json({ error: "Role must be 'admin' or 'member'" });
    return;
  }
  const self = req.dbUser!;
  const target = await db.select().from(usersTable).where(eq(usersTable.id, id)).limit(1);
  if (!target.length) {
    res.status(404).json({ error: "User not found" });
    return;
  }
  if (isBootstrapAdmin(target[0].email) && role !== "admin") {
    res.status(400).json({ error: "Cannot remove admin role from a bootstrap admin account. Remove it from BOOTSTRAP_ADMIN_EMAILS first." });
    return;
  }
  await db.update(usersTable).set({ role, updatedAt: new Date() }).where(eq(usersTable.id, id));
  logger.info({ actorId: self.id, targetId: id, role }, "Admin role updated");
  res.json({ ok: true, id, role });
});

// POST /api/admin/extract-signal — AI screenshot → signal fields
router.post("/extract-signal", requireAuth, requireAdmin, aiRateLimit, async (req: Request, res: Response) => {
  const { imageBase64 } = req.body as { imageBase64?: string };
  if (!imageBase64) {
    res.status(400).json({ error: "imageBase64 is required" });
    return;
  }

  let openai: OpenAI;
  try {
    openai = getOpenAI();
  } catch {
    res.status(503).json({ error: "AI scanning is not configured. Add OPENAI_API_KEY to enable this feature." });
    return;
  }

  const prompt = `You are a financial data extractor. The user has uploaded a screenshot of a stock or options trade from a brokerage platform, trading app, or signal alert.

Extract every field you can find and return a JSON object with these exact keys (omit a key if the value is not visible or not applicable):

{
  "asset": "ticker symbol e.g. NVDA",
  "market": "Stocks" or "Crypto",
  "direction": "Long" or "Short",
  "isOption": true or false,
  "optionType": "Call" or "Put",
  "contract": "full OCC-style contract string e.g. NVDA 22 AUG 26 130 C",
  "expiration": "human readable date e.g. Aug 22, 2026",
  "strike": "strike price with $ e.g. $130.00",
  "premium": "option premium / debit paid e.g. $3.42",
  "bid": "bid price e.g. $3.38",
  "ask": "ask price e.g. $3.46",
  "entry": "entry price for the underlying or debit paid",
  "target": "price target",
  "stop": "stop loss",
  "impliedVolatility": "IV as percentage string e.g. 48.6%",
  "delta": "delta as string number e.g. 0.42",
  "gamma": "gamma as string number e.g. 0.018",
  "theta": "theta as string number e.g. -0.11",
  "vega": "vega as string number e.g. 0.19",
  "openInterest": "open interest e.g. 18,420",
  "timeframe": "trade timeframe or expiry context e.g. Aug 22 expiry"
}

Return ONLY the JSON object, no explanation or markdown code block.`;

  try {
    const response = await openai.chat.completions.create({
      model: "gpt-4o",
      max_tokens: 600,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: prompt },
            {
              type: "image_url",
              image_url: {
                url: `data:image/jpeg;base64,${imageBase64}`,
                detail: "high",
              },
            },
          ],
        },
      ],
    });

    const raw = response.choices[0]?.message?.content?.trim() ?? "";
    const clean = raw.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();

    let parsed: Record<string, string | boolean>;
    try {
      parsed = JSON.parse(clean) as Record<string, string | boolean>;
    } catch {
      logger.warn({ raw }, "AI response was not valid JSON");
      res.status(422).json({ error: "Could not parse signal data from screenshot. Try a clearer image or fill in the fields manually." });
      return;
    }

    logger.info({ asset: parsed.asset }, "Signal extracted from screenshot via AI");
    res.json(parsed);
  } catch (err) {
    logger.error(err, "OpenAI vision call failed");
    res.status(502).json({ error: "AI screenshot scan failed. Check your OpenAI API key and try again." });
  }
});

// GET /api/admin/tickets — every submitted technical-support ticket, most
// recent first, so an open issue never scrolls out of view behind old
// resolved ones.
router.get("/tickets", requireAuth, requireAdmin, async (_req: Request, res: Response) => {
  try {
    const tickets = await db.select().from(supportTicketsTable).orderBy(desc(supportTicketsTable.createdAt));
    res.json({ tickets });
  } catch (err) {
    logger.error(err, "Failed to fetch support tickets");
    res.status(500).json({ error: "Could not load support tickets." });
  }
});

// PATCH /api/admin/tickets/:id — mark a ticket open/resolved
router.patch("/tickets/:id", requireAuth, requireAdmin, async (req: Request, res: Response) => {
  const id = String(req.params.id);
  const { status } = req.body as { status?: "open" | "resolved" };
  if (status !== "open" && status !== "resolved") {
    res.status(400).json({ error: "status must be 'open' or 'resolved'" });
    return;
  }
  const existing = await db.select().from(supportTicketsTable).where(eq(supportTicketsTable.id, id)).limit(1);
  if (!existing.length) {
    res.status(404).json({ error: "Ticket not found" });
    return;
  }
  await db.update(supportTicketsTable).set({ status, updatedAt: new Date() }).where(eq(supportTicketsTable.id, id));
  res.json({ ok: true, id, status });
});

// GET /api/admin/mentorship-requests — every mentorship booking request,
// most recent first, joined with the requester's email/name so the admin
// panel doesn't need a second lookup per row.
router.get("/mentorship-requests", requireAuth, requireAdmin, async (_req: Request, res: Response) => {
  try {
    const rows = await db
      .select({
        id: mentorshipBookingsTable.id,
        userEmail: usersTable.email,
        userName: usersTable.name,
        day: mentorshipBookingsTable.day,
        sessionDate: mentorshipBookingsTable.sessionDate,
        slot: mentorshipBookingsTable.slot,
        status: mentorshipBookingsTable.status,
        createdAt: mentorshipBookingsTable.createdAt,
      })
      .from(mentorshipBookingsTable)
      .innerJoin(usersTable, eq(usersTable.id, mentorshipBookingsTable.userId))
      .orderBy(desc(mentorshipBookingsTable.createdAt));
    res.json({ requests: rows });
  } catch (err) {
    logger.error(err, "Failed to fetch mentorship requests");
    res.status(500).json({ error: "Could not load mentorship requests." });
  }
});

// PATCH /api/admin/mentorship-requests/:id — confirm or decline a pending
// request. Only acts on requests still in "pending" — a request that was
// already decided (or that the member has since cancelled) is left alone.
router.patch("/mentorship-requests/:id", requireAuth, requireAdmin, async (req: Request, res: Response) => {
  const id = String(req.params.id);
  const { status } = req.body as { status?: "confirmed" | "declined" };
  if (status !== "confirmed" && status !== "declined") {
    res.status(400).json({ error: "status must be 'confirmed' or 'declined'" });
    return;
  }

  try {
    const rows = await db
      .select({
        id: mentorshipBookingsTable.id,
        status: mentorshipBookingsTable.status,
        sessionDate: mentorshipBookingsTable.sessionDate,
        slot: mentorshipBookingsTable.slot,
        userEmail: usersTable.email,
      })
      .from(mentorshipBookingsTable)
      .innerJoin(usersTable, eq(usersTable.id, mentorshipBookingsTable.userId))
      .where(eq(mentorshipBookingsTable.id, id))
      .limit(1);
    const request = rows[0];
    if (!request) {
      res.status(404).json({ error: "Request not found" });
      return;
    }
    if (request.status !== "pending") {
      res.status(400).json({ error: `This request is already ${request.status}, not pending.` });
      return;
    }

    await db.update(mentorshipBookingsTable).set({ status, updatedAt: new Date() }).where(eq(mentorshipBookingsTable.id, id));
    logger.info({ requestId: id, status }, "Mentorship request decision recorded");
    res.json({ ok: true, id, status });

    // Fire-and-forget — the decision is already saved above regardless of
    // whether this send succeeds.
    const session = { sessionDate: request.sessionDate, slot: request.slot };
    if (status === "confirmed") {
      void sendMentorshipRequestConfirmed(request.userEmail, session);
    } else {
      void sendMentorshipDeclined(request.userEmail, session);
    }
  } catch (err) {
    logger.error(err, "Failed to update mentorship request");
    res.status(500).json({ error: "Failed to update mentorship request" });
  }
});

// GET /api/admin/referrals — every referral, most recent first, enriched
// with referrer/referred display info so the admin panel doesn't need a
// second lookup per row. This is also where the daily-limit fraud guard
// (docs/referral-program-plan.md) surfaces anything it held for manual
// review: those rows carry `status: "pending"` and `fraudFlag: true`.
// Auto Trader subscribers, live from Stripe: status, tier, trial end, renewal, MRR.
router.get("/autotrader-subscribers", requireAuth, requireAdmin, async (_req: Request, res: Response) => {
  try {
    res.json(await listAutotraderSubscribers());
  } catch (err) {
    logger.error(err, "Auto Trader subscribers list failed");
    res.status(500).json({ error: "Could not read subscribers from Stripe" });
  }
});

// Sign-up funnel: of the members who signed up (last N days, or all), how many reached each step.
router.get("/signup-funnel", requireAuth, requireAdmin, async (req: Request, res: Response) => {
  const raw = Number(req.query.days);
  const days = Number.isFinite(raw) && raw > 0 ? Math.min(Math.round(raw), 3650) : null;
  try {
    res.json(await signupFunnel(days));
  } catch (err) {
    logger.error(err, "Sign-up funnel failed");
    res.status(500).json({ error: "Could not build the sign-up funnel" });
  }
});

router.get("/referrals", requireAuth, requireAdmin, async (_req: Request, res: Response) => {
  try {
    const referrals = await db.select().from(referralsTable).orderBy(desc(referralsTable.createdAt));

    const userIds = new Set<string>();
    for (const r of referrals) {
      userIds.add(r.referrerId);
      userIds.add(r.referredUserId);
    }
    const relatedUsers = userIds.size > 0
      ? await db
          .select({ id: usersTable.id, email: usersTable.email, name: usersTable.name })
          .from(usersTable)
          .where(inArray(usersTable.id, [...userIds]))
      : [];
    const userById = new Map(relatedUsers.map((u) => [u.id, u]));

    const enriched = referrals.map((r) => ({
      ...r,
      referrer: userById.get(r.referrerId) ?? null,
      referredUser: userById.get(r.referredUserId) ?? null,
    }));

    res.json({ referrals: enriched });
  } catch (err) {
    logger.error(err, "Failed to fetch referrals");
    res.status(500).json({ error: "Could not load referrals." });
  }
});

// PATCH /api/admin/referrals/:id — approve or block a referral the daily
// fraud-limit guard held for review. Only acts on a referral still in
// "pending" — one that's already converted/rewarded/clawed-back/blocked is
// left alone rather than being silently reprocessed. Approving moves it
// into the normal pipeline (converted now, reward eligible after the usual
// hold period) rather than crediting it immediately, so an approved
// referral still gets the same fraud-window protection as any other.
router.patch("/referrals/:id", requireAuth, requireAdmin, async (req: Request, res: Response) => {
  const id = String(req.params.id);
  const { action } = req.body as { action?: "approve" | "block" };
  if (action !== "approve" && action !== "block") {
    res.status(400).json({ error: "action must be 'approve' or 'block'" });
    return;
  }

  try {
    const [referral] = await db.select().from(referralsTable).where(eq(referralsTable.id, id)).limit(1);
    if (!referral) {
      res.status(404).json({ error: "Referral not found" });
      return;
    }
    if (referral.status !== "pending") {
      res.status(400).json({ error: `This referral is already "${referral.status}", not pending review.` });
      return;
    }

    if (action === "approve") {
      await db
        .update(referralsTable)
        .set({
          status: "converted",
          fraudFlag: false,
          convertedAt: new Date(),
          rewardEligibleAt: new Date(Date.now() + REFERRAL_HOLD_DAYS * 24 * 60 * 60 * 1000),
          updatedAt: new Date(),
        } as object)
        .where(eq(referralsTable.id, id));
    } else {
      await db
        .update(referralsTable)
        .set({ status: "blocked", updatedAt: new Date() } as object)
        .where(eq(referralsTable.id, id));
    }

    logger.info({ referralId: id, action }, "Referral review decision recorded");
    res.json({ ok: true, id, status: action === "approve" ? "converted" : "blocked" });
  } catch (err) {
    logger.error(err, "Failed to update referral");
    res.status(500).json({ error: "Failed to update referral" });
  }
});

// POST /api/admin/run-scan — manually trigger the swing/LEAPS/Buy & Hold auto
// scanner (services/signalScanner.ts's runSignalScan, which now checks an
// admin's watchlist first) outside its normal 2-day schedule, so a change to
// the scanner or the watchlist can be tested without waiting for the timer.
// Fire-and-forget, same as the scheduled call: a full run does a batch of
// real network fetches per candidate and can take a while, so this responds
// immediately rather than holding the HTTP request open — any new
// "Watching" candidates just show up in GET /api/signals once the run
// finishes. `manualScanRunning` is a simple in-memory guard (this is a
// single-process API server) against a second click starting an overlapping
// run; runSignalScan itself already catches and logs its own errors, so
// there's nothing else to await or report back here.
let manualScanRunning = false;
router.post("/run-scan", requireAuth, requireAdmin, (req: Request, res: Response) => {
  if (manualScanRunning) {
    res.status(409).json({ error: "A scan is already running — give it a minute and try again." });
    return;
  }
  manualScanRunning = true;
  logger.info({ actorId: req.dbUser!.id }, "Manual signal scan triggered from admin panel");
  res.status(202).json({ ok: true, message: "Scan started — new Watching candidates will show up in the list in a minute or two." });
  void runSignalScan().finally(() => { manualScanRunning = false; });
});

export default router;
