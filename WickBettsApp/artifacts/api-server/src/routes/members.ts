// Member bots API (docs/adr/0017-member-strategy-selector.md).
//
// Members: setup + risk agreement, the template catalog (admin-greenlit lanes
// as editable templates), their own strategies (hand-built, copied, or
// translated by the AI builder), backtests, placing adopted strategies on
// tickers, and approving or skipping every proposed order. Paper only.
//
// Admin: greenlight / withdraw templates from proven pipeline lanes, grant credits.
// The admin auto-trader itself (routes/autotrade.ts) is untouched.

import { PROVIDERS, verifyFeed, type FeedProvider } from "../services/members/dataFeeds.js";
import { decryptSecret, encryptSecret } from "../lib/secretBox.js";
import { Router, type Request, type Response } from "express";
import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import {
  db,
  autotradeStrategiesTable,
  memberAgreementsTable,
  memberLaneJobsTable,
  memberLaneTemplatesTable,
  memberOrdersTable,
  memberPlacementsTable,
  memberProfilesTable,
  memberDataFeedsTable,
  memberStrategiesTable,
  subscriptionsTable,
  usersTable,
  type MemberStrategy,
  type MemberDataFeed,
} from "../lib/db.js";
import { autotraderAccess } from "../lib/autotraderAccess.js";
import { brokerPresets } from "../services/autotrade/brokerPresets.js";
import { requireAdmin, requireAuth } from "../middlewares/requireAuth.js";
import { aiRateLimit, rateLimit } from "../middlewares/rateLimit.js";
import { logger } from "../lib/logger.js";
import { hasAnthropicKey } from "../lib/anthropic.js";
import { marketBoard } from "../services/marketBoard.js";
import { playbookByKey } from "../services/autotrade/pipeline.js";
import { AGREEMENT_TEXT, AGREEMENT_VERSION, agreementHash, validTypedName } from "../services/members/agreement.js";
import { creditBalance, creditHistory, creditsFunded, creditPricing, grantCredits } from "../services/members/credits.js";
import { runBuilder } from "../services/members/laneBuilder.js";
import { TRAINING, isBotMarket, strategyFamily, trainingOf, type Training } from "../services/members/training.js";
import {
  approveOrder,
  closeOrderNow,
  forgetMemberFeed,
  memberBars,
  memberRunnerStatus,
  membersEnabled,
  normalizeSymbol,
  rejectOrder,
  startMemberRunner,
} from "../services/members/memberRunner.js";
import { allConfirmed, backtestRules, ruleChecklist, templatePlaybookAllowed, validateRules, type MemberRules } from "../services/members/rules.js";

const router = Router();
router.use(requireAuth);

/**
 * The Auto Trader is a paid subscription (lib/autotraderAccess.ts), with or
 * without a base plan, or an admin. Without it a member can still see
 * their status (/me), read the agreement and see Bot World's market board, so
 * the app can show what they'd get. Everything else needs access.
 */
const OPEN_FOR_EVERYONE = new Set(["/me", "/agreement", "/market-board"]);
export async function requireAutotrader(req: Request, res: Response, next: (err?: unknown) => void): Promise<void> {
  if (req.method === "GET" && OPEN_FOR_EVERYONE.has(req.path)) return next();
  try {
    const subs = await db.select().from(subscriptionsTable).where(eq(subscriptionsTable.userId, req.dbUser!.id));
    const a = autotraderAccess(req.dbUser!, subs);
    if (!a.access) {
      res.status(403).json({
        error: a.reason === "lapsed" ? "Your Auto Trader subscription has ended. Restart it to use your bot." : "Start the Auto Trader to use your bot.",
        code: "AUTOTRADER_REQUIRED",
        reason: a.reason,
      });
      return;
    }
    next();
  } catch (err) {
    next(err);
  }
}
router.use(requireAutotrader);

const MARKETS = ["stocks", "options", "futures", "crypto"];
const EXPERIENCE = ["new", "some", "experienced"];
const RISK_LEVELS = ["low", "medium", "high"];
const MAX_STRATEGIES = 30;
const MAX_PLACEMENTS = 20;
const backtestLimit = rateLimit({ name: "member_backtest", max: 20, windowMs: 10 * 60 * 1000 });

const uid = (req: Request) => req.dbUser!.id;
const bad = (res: Response, error: string, status = 400) => res.status(status).json({ error });

// ── Your own market data (dataFeeds.ts) ─────────────────────────────────────
// We can't resell exchange data: a member who wants live prices buys them from a
// provider and pastes the key here. It's checked with a small request, stored
// encrypted, and never shown again (only the provider and the last 4 characters).

const feedLimit = rateLimit({ name: "member_data_feed", max: 10, windowMs: 10 * 60 * 1000 });
const last4 = (k: string) => (k.length > 4 ? `…${k.slice(-4)}` : "…");

router.get("/data-feed", async (req, res) => {
  const [row] = (await db.select().from(memberDataFeedsTable).where(eq(memberDataFeedsTable.userId, uid(req))).limit(1)) as MemberDataFeed[];
  let hint: string | null = null;
  if (row) {
    try {
      hint = last4(decryptSecret(row.keyCiphertext));
    } catch {
      hint = null;
    }
  }
  res.json({
    providers: Object.values(PROVIDERS),
    feed: row ? { provider: row.provider, keyHint: hint, plan: row.plan, status: row.status, lastError: row.lastError, verifiedAt: row.verifiedAt } : null,
  });
});

router.put("/data-feed", feedLimit, async (req, res) => {
  const b = (req.body ?? {}) as { provider?: unknown; key?: unknown; secret?: unknown };
  const provider = typeof b.provider === "string" && b.provider in PROVIDERS ? (b.provider as FeedProvider) : null;
  if (!provider) return void bad(res, "Pick a data provider");
  const key = typeof b.key === "string" ? b.key.trim() : "";
  const secret = typeof b.secret === "string" ? b.secret.trim() : "";
  if (key.length < 8 || key.length > 300) return void bad(res, `Paste your ${PROVIDERS[provider].name} ${PROVIDERS[provider].fields.key}`);
  if (PROVIDERS[provider].fields.secret && (secret.length < 8 || secret.length > 300)) return void bad(res, `Paste your ${PROVIDERS[provider].name} ${PROVIDERS[provider].fields.secret}`);
  let verified: { plan: string | null; sample: string };
  try {
    verified = await verifyFeed({ provider, key, secret: secret || null });
  } catch (err) {
    return void bad(res, `That key didn't work: ${err instanceof Error ? err.message : String(err)}`, 422);
  }
  const row = {
    provider,
    keyCiphertext: encryptSecret(key),
    secretCiphertext: secret ? encryptSecret(secret) : null,
    plan: verified.plan,
    status: "ok",
    lastError: null,
    verifiedAt: new Date(),
    updatedAt: new Date(),
  };
  await db.insert(memberDataFeedsTable).values({ userId: uid(req), ...row }).onConflictDoUpdate({ target: memberDataFeedsTable.userId, set: row });
  forgetMemberFeed(uid(req));
  res.json({ ok: true, provider, plan: verified.plan, sample: verified.sample, keyHint: last4(key) });
});

router.delete("/data-feed", async (req, res) => {
  await db.delete(memberDataFeedsTable).where(eq(memberDataFeedsTable.userId, uid(req)));
  forgetMemberFeed(uid(req));
  res.json({ ok: true });
});

async function hasAgreement(userId: string): Promise<boolean> {
  const [a] = await db
    .select({ id: memberAgreementsTable.id })
    .from(memberAgreementsTable)
    .where(and(eq(memberAgreementsTable.userId, userId), eq(memberAgreementsTable.version, AGREEMENT_VERSION)))
    .limit(1);
  return !!a;
}

async function profileOf(userId: string) {
  const [p] = await db.select().from(memberProfilesTable).where(eq(memberProfilesTable.userId, userId)).limit(1);
  return p ?? null;
}

async function ownStrategy(userId: string, id: string): Promise<MemberStrategy | null> {
  const [s] = await db.select().from(memberStrategiesTable).where(and(eq(memberStrategiesTable.id, id), eq(memberStrategiesTable.userId, userId))).limit(1);
  return s ?? null;
}

function rulesOf(s: MemberStrategy): MemberRules | null {
  const v = validateRules(s.rules, { allowPlaybook: s.origin === "template" });
  return v.ok ? v.rules : null;
}

/** Demo training per strategy: its closed paper trades (training.ts). */
async function trainingFor(userId: string): Promise<Map<string, Training>> {
  const rows = (await db
    .select({ strategyId: memberOrdersTable.strategyId, pnlUsd: memberOrdersTable.pnlUsd })
    .from(memberOrdersTable)
    .where(and(eq(memberOrdersTable.userId, userId), eq(memberOrdersTable.status, "closed")))) as Array<{ strategyId: string; pnlUsd: number | null }>;
  const by = new Map<string, number[]>();
  for (const r of rows) {
    if (r.pnlUsd === null) continue;
    by.set(r.strategyId, [...(by.get(r.strategyId) ?? []), r.pnlUsd]);
  }
  return new Map([...by.entries()].map(([k, v]) => [k, trainingOf(v)]));
}

/** Puts a bot's market on the member's profile (attaching a strategy turns its bot on). */
async function turnBotOn(userId: string, bot: string): Promise<void> {
  const p = await profileOf(userId);
  if (!p || p.markets.includes(bot)) return;
  await db.update(memberProfilesTable).set({ markets: [...p.markets, bot], updatedAt: new Date() }).where(eq(memberProfilesTable.userId, userId));
}

function strategyView(s: MemberStrategy) {
  const rules = rulesOf(s);
  return { ...s, checklist: rules ? ruleChecklist(rules) : [], valid: !!rules };
}

/** Setup is done when markets, experience and risk level are set and the current agreement is signed. */
async function readiness(userId: string) {
  const [profile, agreed] = await Promise.all([profileOf(userId), hasAgreement(userId)]);
  const profileDone = !!profile && profile.markets.length > 0 && !!profile.experience && !!profile.riskLevel;
  return { profile, agreed, ready: profileDone && agreed };
}

// ── Overview ────────────────────────────────────────────────────────────────

// GET /api/members/market-board: the same public market picture (sector heatmap,
// indexes) the admin Bot World shows on its billboards. Market data only, no
// account data (2-minute cache in the service).
router.get("/market-board", async (_req, res) => {
  try {
    // The owner's options watchlist (groups, watch tags) stays out of the member view.
    const b = await marketBoard();
    res.json({ ...b, groups: [], sectors: b.sectors.map((sec) => ({ ...sec, stocks: sec.stocks.map((st) => ({ ...st, watch: null })) })) });
  } catch (err) {
    res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.get("/me", async (req, res) => {
  const userId = uid(req);
  const [r, credits, funded, pending, open, subs] = await Promise.all([
    readiness(userId),
    creditBalance(userId),
    creditsFunded(userId),
    db.select({ id: memberOrdersTable.id }).from(memberOrdersTable).where(and(eq(memberOrdersTable.userId, userId), eq(memberOrdersTable.status, "pending"))),
    db.select({ id: memberOrdersTable.id }).from(memberOrdersTable).where(and(eq(memberOrdersTable.userId, userId), eq(memberOrdersTable.status, "open"))),
    db.select().from(subscriptionsTable).where(eq(subscriptionsTable.userId, userId)),
  ]);
  res.json({
    access: autotraderAccess(req.dbUser!, subs),
    enabled: membersEnabled(),
    mode: "paper",
    approvalRequired: true,
    profile: r.profile,
    agreement: { accepted: r.agreed, version: AGREEMENT_VERSION },
    ready: r.ready,
    credits,
    creditsFunded: funded,
    pricing: creditPricing(),
    aiBuilder: hasAnthropicKey(),
    pendingOrders: pending.length,
    openPositions: open.length,
    runner: memberRunnerStatus,
    // For members who want a broker account for later (bots stay paper until they pass their evaluation).
    broker: brokerPresets().genesisfx,
  });
});

router.put("/profile", async (req, res) => {
  const b = (req.body ?? {}) as Record<string, unknown>;
  const markets = Array.isArray(b.markets) ? [...new Set(b.markets.filter((m): m is string => typeof m === "string" && MARKETS.includes(m)))] : null;
  if (!markets?.length) return void bad(res, "Pick at least one market");
  if (typeof b.experience !== "string" || !EXPERIENCE.includes(b.experience)) return void bad(res, "Pick your experience");
  if (typeof b.riskLevel !== "string" || !RISK_LEVELS.includes(b.riskLevel)) return void bad(res, "Pick a risk level (it only sets position size)");
  const values = { markets, experience: b.experience, riskLevel: b.riskLevel, updatedAt: new Date() };
  await db
    .insert(memberProfilesTable)
    .values({ userId: uid(req), ...values })
    .onConflictDoUpdate({ target: memberProfilesTable.userId, set: values });
  res.json({ ok: true, profile: await profileOf(uid(req)) });
});

router.post("/paper/reset", async (req, res) => {
  const userId = uid(req);
  const open = await db.select({ id: memberOrdersTable.id }).from(memberOrdersTable).where(and(eq(memberOrdersTable.userId, userId), inArray(memberOrdersTable.status, ["open", "pending"])));
  if (open.length) return void bad(res, "Close open positions and answer pending orders first", 409);
  await db.update(memberProfilesTable).set({ paperBalance: 10000, paperStartBalance: 10000, updatedAt: new Date() }).where(eq(memberProfilesTable.userId, userId));
  res.json({ ok: true });
});

// ── Agreement (insert-only) ─────────────────────────────────────────────────

router.get("/agreement", (_req, res) => {
  res.json({ version: AGREEMENT_VERSION, text: AGREEMENT_TEXT, hash: agreementHash() });
});

router.post("/agreement", async (req, res) => {
  const b = (req.body ?? {}) as Record<string, unknown>;
  const name = validTypedName(b.typedName);
  if (!name) return void bad(res, "Type your full name to sign");
  if (b.version !== AGREEMENT_VERSION || b.hash !== agreementHash()) return void bad(res, "The agreement changed; reload it and read the current version", 409);
  if (b.understood !== true) return void bad(res, "Confirm that you understand you can lose money and accept full responsibility");
  await db.insert(memberAgreementsTable).values({
    id: randomUUID(),
    userId: uid(req),
    version: AGREEMENT_VERSION,
    textHash: agreementHash(),
    typedName: name,
    ip: req.ip ?? null,
    userAgent: String(req.headers["user-agent"] ?? "").slice(0, 300) || null,
  });
  res.json({ ok: true });
});

// ── Template catalog ────────────────────────────────────────────────────────

router.get("/templates", async (_req, res) => {
  const rows = await db.select().from(memberLaneTemplatesTable).where(eq(memberLaneTemplatesTable.published, true)).orderBy(desc(memberLaneTemplatesTable.publishedAt));
  res.json({
    templates: rows.map((t) => {
      const v = validateRules(t.rules, { allowPlaybook: true });
      const fam = strategyFamily(t.playbook);
      return { ...t, family: fam.name, blurb: fam.blurb, checklist: v.ok ? ruleChecklist(v.rules) : [] };
    }),
    disclaimer: "Templates are examples to copy, review and make your own. They are not recommendations. Statistics are simulated (hypothetical) results.",
  });
});

router.post("/templates/:id/copy", async (req, res) => {
  const userId = uid(req);
  const [t] = await db.select().from(memberLaneTemplatesTable).where(and(eq(memberLaneTemplatesTable.id, String(req.params.id)), eq(memberLaneTemplatesTable.published, true))).limit(1);
  if (!t) return void bad(res, "Template not found", 404);
  const count = await db.select({ id: memberStrategiesTable.id }).from(memberStrategiesTable).where(eq(memberStrategiesTable.userId, userId));
  if (count.length >= MAX_STRATEGIES) return void bad(res, `You can keep up to ${MAX_STRATEGIES} strategies; archive one first`, 409);
  const bot = (req.body as Record<string, unknown> | undefined)?.bot;
  if (bot !== undefined && bot !== null && !isBotMarket(bot)) return void bad(res, "Unknown bot");
  const id = randomUUID();
  await db.insert(memberStrategiesTable).values({ id, userId, name: `My ${t.title}`.slice(0, 60), origin: "template", templateId: t.id, rules: t.rules as object, status: "draft", bot: isBotMarket(bot) ? bot : null });
  if (isBotMarket(bot)) await turnBotOn(userId, bot);
  res.json({ strategy: strategyView((await ownStrategy(userId, id))!) });
});

// ── Strategies ──────────────────────────────────────────────────────────────

router.get("/strategies", async (req, res) => {
  const rows = await db.select().from(memberStrategiesTable).where(eq(memberStrategiesTable.userId, uid(req))).orderBy(desc(memberStrategiesTable.updatedAt));
  const placements = await db.select().from(memberPlacementsTable).where(eq(memberPlacementsTable.userId, uid(req)));
  const training = await trainingFor(uid(req));
  res.json({
    strategies: rows
      .filter((s) => s.status !== "archived")
      .map((s) => ({ ...strategyView(s), placements: placements.filter((p) => p.strategyId === s.id), training: training.get(s.id) ?? trainingOf([]) })),
    training: { minTrades: TRAINING.minTrades, minProfitFactor: TRAINING.minProfitFactor, liveOpen: false },
  });
});

router.get("/strategies/:id", async (req, res) => {
  const s = await ownStrategy(uid(req), String(req.params.id));
  if (!s) return void bad(res, "Not found", 404);
  const placements = await db.select().from(memberPlacementsTable).where(eq(memberPlacementsTable.strategyId, s.id));
  res.json({ strategy: { ...strategyView(s), placements } });
});

/** Hand-built strategy from blocks. */
router.post("/strategies", async (req, res) => {
  const userId = uid(req);
  const b = (req.body ?? {}) as Record<string, unknown>;
  const name = typeof b.name === "string" && b.name.trim() ? b.name.trim().slice(0, 60) : null;
  if (!name) return void bad(res, "Name your strategy");
  const v = validateRules(b.rules);
  if (!v.ok) return void res.status(400).json({ error: "Fix these first", errors: v.errors });
  const count = await db.select({ id: memberStrategiesTable.id }).from(memberStrategiesTable).where(eq(memberStrategiesTable.userId, userId));
  if (count.length >= MAX_STRATEGIES) return void bad(res, `You can keep up to ${MAX_STRATEGIES} strategies; archive one first`, 409);
  const id = randomUUID();
  await db.insert(memberStrategiesTable).values({ id, userId, name, origin: "custom", rules: v.rules, status: "draft" });
  res.json({ strategy: strategyView((await ownStrategy(userId, id))!) });
});

/** Any edit sends the strategy back to draft: it must be reviewed and adopted again, and its tickers pause. */
router.put("/strategies/:id", async (req, res) => {
  const s = await ownStrategy(uid(req), String(req.params.id));
  if (!s || s.status === "archived") return void bad(res, "Not found", 404);
  const b = (req.body ?? {}) as Record<string, unknown>;
  const patch: Partial<typeof memberStrategiesTable.$inferInsert> = { updatedAt: new Date() };
  if (b.name !== undefined) {
    if (typeof b.name !== "string" || !b.name.trim()) return void bad(res, "Name can't be empty");
    patch.name = b.name.trim().slice(0, 60);
  }
  if (b.rules !== undefined) {
    const v = validateRules(b.rules, { allowPlaybook: s.origin === "template" });
    if (!v.ok) return void res.status(400).json({ error: "Fix these first", errors: v.errors });
    patch.rules = v.rules;
    patch.status = "draft";
    patch.confirmedRules = null;
    patch.adoptedAt = null;
    patch.lastBacktest = null;
  }
  await db.update(memberStrategiesTable).set(patch).where(eq(memberStrategiesTable.id, s.id));
  res.json({ strategy: strategyView((await ownStrategy(uid(req), s.id))!) });
});

/**
 * Drag a strategy onto a bot (or off it: bot null). Attached strategies train on demo (paper,
 * approve each order); live needs the demo record (training.ts) and isn't open to members yet.
 */
router.post("/strategies/:id/attach", async (req, res) => {
  const userId = uid(req);
  const s = await ownStrategy(userId, String(req.params.id));
  if (!s || s.status === "archived") return void bad(res, "Not found", 404);
  const b = (req.body ?? {}) as Record<string, unknown>;
  const bot = b.bot === null ? null : isBotMarket(b.bot) ? b.bot : undefined;
  if (bot === undefined) return void bad(res, "Pick a bot: stocks, options, futures or crypto");
  if (b.mode === "live") {
    const t = (await trainingFor(userId)).get(s.id) ?? trainingOf([]);
    if (!t.ready) return void bad(res, `Train it on demo first: ${t.next}`, 409);
    return void bad(res, "Your strategy passed demo training. Live orders for member bots open soon; it keeps trading on demo until then.", 409);
  }
  await db.update(memberStrategiesTable).set({ bot, updatedAt: new Date() }).where(eq(memberStrategiesTable.id, s.id));
  if (bot) await turnBotOn(userId, bot);
  if (!bot) await db.update(memberPlacementsTable).set({ enabled: false }).where(eq(memberPlacementsTable.strategyId, s.id));
  res.json({ strategy: strategyView((await ownStrategy(userId, s.id))!) });
});

router.post("/strategies/:id/archive", async (req, res) => {
  const s = await ownStrategy(uid(req), String(req.params.id));
  if (!s) return void bad(res, "Not found", 404);
  const live = await db.select({ id: memberOrdersTable.id }).from(memberOrdersTable).where(and(eq(memberOrdersTable.strategyId, s.id), eq(memberOrdersTable.status, "open")));
  if (live.length) return void bad(res, "Close this strategy's open positions first", 409);
  await db.update(memberStrategiesTable).set({ status: "archived", updatedAt: new Date() }).where(eq(memberStrategiesTable.id, s.id));
  await db.update(memberPlacementsTable).set({ enabled: false }).where(eq(memberPlacementsTable.strategyId, s.id));
  res.json({ ok: true });
});

router.post("/strategies/:id/backtest", backtestLimit, async (req, res) => {
  const s = await ownStrategy(uid(req), String(req.params.id));
  if (!s) return void bad(res, "Not found", 404);
  const rules = rulesOf(s);
  if (!rules) return void bad(res, "Fix the strategy's rules first");
  const symbol = normalizeSymbol((req.body as Record<string, unknown> | undefined)?.symbol);
  if (!symbol) return void bad(res, "Enter a ticker, e.g. SPY, AAPL, ES=F or BTC-USD");
  try {
    const bars = await memberBars(symbol, rules.timeframe, "backtest", uid(req));
    if (bars.length < 100) return void bad(res, `Couldn't load enough ${rules.timeframe} history for ${symbol}. Check the ticker (AAPL, SPY, ES=F, BTC-USD) or try again later.`, 422);
    const result = await backtestRules(bars, rules, { symbol });
    const summary = { symbol, at: new Date().toISOString(), ...result, simulated: true };
    await db.update(memberStrategiesTable).set({ lastBacktest: summary }).where(eq(memberStrategiesTable.id, s.id));
    res.json({ backtest: summary, disclaimer: AGREEMENT_TEXT.split("\n\n")[5] });
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err) }, "[members] backtest failed");
    bad(res, "Backtest failed; try again shortly", 502);
  }
});

/** The member confirms every rule (and the approval rule) and adopts the strategy as their own. */
router.post("/strategies/:id/adopt", async (req, res) => {
  const userId = uid(req);
  const s = await ownStrategy(userId, String(req.params.id));
  if (!s || s.status === "archived") return void bad(res, "Not found", 404);
  if (!(await hasAgreement(userId))) return void bad(res, "Sign the member agreement first", 409);
  const rules = rulesOf(s);
  if (!rules) return void bad(res, "Fix the strategy's rules first");
  const confirmed = (req.body as Record<string, unknown> | undefined)?.confirmedRules;
  if (!allConfirmed(rules, confirmed)) return void bad(res, "Review and confirm every rule before adopting");
  await db
    .update(memberStrategiesTable)
    .set({ status: "adopted", confirmedRules: confirmed as string[], adoptedAt: new Date(), updatedAt: new Date() })
    .where(eq(memberStrategiesTable.id, s.id));
  res.json({ strategy: strategyView((await ownStrategy(userId, s.id))!) });
});

// ── AI builder ──────────────────────────────────────────────────────────────

router.post("/builder", aiRateLimit, async (req, res) => {
  const userId = uid(req);
  if (!(await hasAgreement(userId))) return void bad(res, "Sign the member agreement first", 409);
  const b = (req.body ?? {}) as Record<string, unknown>;
  const prompt = typeof b.prompt === "string" ? b.prompt : "";
  let current: { id: string; rules: MemberRules } | null = null;
  if (typeof b.strategyId === "string") {
    const s = await ownStrategy(userId, b.strategyId);
    if (!s || s.status === "archived") return void bad(res, "Strategy not found", 404);
    if (s.origin === "template") return void bad(res, "Template copies are edited with the blocks, not the AI builder");
    const rules = rulesOf(s);
    if (!rules) return void bad(res, "Fix the strategy's rules first");
    current = { id: s.id, rules };
  }
  const out = await runBuilder(userId, prompt, current);
  if (!out.ok) {
    const status = out.code === "insufficient_credits" ? 402 : out.code === "bad_prompt" ? 400 : 503;
    return void res.status(status).json({ error: out.message, code: out.code, balance: out.balance });
  }
  let strategy = null;
  if (out.reply.status === "ok") {
    if (current) {
      await db
        .update(memberStrategiesTable)
        .set({ rules: out.reply.rules, sourceText: prompt.trim().slice(0, 2000), status: "draft", confirmedRules: null, adoptedAt: null, lastBacktest: null, updatedAt: new Date() })
        .where(eq(memberStrategiesTable.id, current.id));
      strategy = strategyView((await ownStrategy(userId, current.id))!);
    } else {
      const id = randomUUID();
      const bot = isBotMarket(b.bot) ? b.bot : null;
      await db.insert(memberStrategiesTable).values({ id, userId, name: out.reply.name, origin: "ai", rules: out.reply.rules, status: "draft", sourceText: prompt.trim().slice(0, 2000), bot });
      if (bot) await turnBotOn(userId, bot);
      strategy = strategyView((await ownStrategy(userId, id))!);
    }
  }
  res.json({ reply: out.reply, charged: out.charged, balance: out.balance, strategy });
});

router.get("/builder/jobs", async (req, res) => {
  const jobs = await db.select().from(memberLaneJobsTable).where(eq(memberLaneJobsTable.userId, uid(req))).orderBy(desc(memberLaneJobsTable.createdAt)).limit(20);
  res.json({ jobs });
});

// ── Credits ─────────────────────────────────────────────────────────────────

router.get("/credits", async (req, res) => {
  const [balance, history] = await Promise.all([creditBalance(uid(req)), creditHistory(uid(req))]);
  res.json({ balance, history, ...creditPricing() });
});

// ── Placements ──────────────────────────────────────────────────────────────

router.post("/placements", async (req, res) => {
  const userId = uid(req);
  const r = await readiness(userId);
  if (!r.ready) return void bad(res, "Finish setup and sign the agreement first", 409);
  const b = (req.body ?? {}) as Record<string, unknown>;
  const s = typeof b.strategyId === "string" ? await ownStrategy(userId, b.strategyId) : null;
  if (!s) return void bad(res, "Strategy not found", 404);
  if (s.status !== "adopted") return void bad(res, "Review and adopt the strategy before putting it on a ticker", 409);
  const symbol = normalizeSymbol(b.symbol);
  if (!symbol) return void bad(res, "Enter a ticker, e.g. SPY, AAPL, ES=F or BTC-USD");
  const mine = await db.select({ id: memberPlacementsTable.id }).from(memberPlacementsTable).where(eq(memberPlacementsTable.userId, userId));
  if (mine.length >= MAX_PLACEMENTS) return void bad(res, `Up to ${MAX_PLACEMENTS} tickers across your strategies`, 409);
  const id = randomUUID();
  const rows = await db.insert(memberPlacementsTable).values({ id, userId, strategyId: s.id, symbol, enabled: true }).onConflictDoNothing().returning();
  if (!rows.length) return void bad(res, `${symbol} is already on this strategy`, 409);
  res.json({ placement: rows[0] });
});

router.patch("/placements/:id", async (req, res) => {
  const enabled = (req.body as Record<string, unknown> | undefined)?.enabled;
  if (typeof enabled !== "boolean") return void bad(res, "enabled must be true or false");
  const [p] = await db
    .update(memberPlacementsTable)
    .set({ enabled })
    .where(and(eq(memberPlacementsTable.id, String(req.params.id)), eq(memberPlacementsTable.userId, uid(req))))
    .returning();
  if (!p) return void bad(res, "Not found", 404);
  res.json({ placement: p });
});

router.delete("/placements/:id", async (req, res) => {
  const id = String(req.params.id);
  const live = await db.select({ id: memberOrdersTable.id }).from(memberOrdersTable).where(and(eq(memberOrdersTable.placementId, id), eq(memberOrdersTable.status, "open")));
  if (live.length) return void bad(res, "Close the open position on this ticker first", 409);
  await db.delete(memberPlacementsTable).where(and(eq(memberPlacementsTable.id, id), eq(memberPlacementsTable.userId, uid(req))));
  res.json({ ok: true });
});

// ── Orders: every one waits for the member ──────────────────────────────────

router.get("/orders", async (req, res) => {
  const status = typeof req.query.status === "string" ? req.query.status.split(",").filter(Boolean) : null;
  const where = status?.length ? and(eq(memberOrdersTable.userId, uid(req)), inArray(memberOrdersTable.status, status)) : eq(memberOrdersTable.userId, uid(req));
  const orders = await db.select().from(memberOrdersTable).where(where).orderBy(desc(memberOrdersTable.createdAt)).limit(100);
  res.json({ orders });
});

router.post("/orders/:id/approve", async (req, res) => {
  const out = await approveOrder(uid(req), String(req.params.id));
  if (!out.ok) return void res.status(out.status).json({ error: out.error });
  res.json({ order: out.order });
});

router.post("/orders/:id/reject", async (req, res) => {
  const out = await rejectOrder(uid(req), String(req.params.id));
  if (!out.ok) return void res.status(out.status).json({ error: out.error });
  res.json({ order: out.order });
});

router.post("/orders/:id/close", async (req, res) => {
  const out = await closeOrderNow(uid(req), String(req.params.id));
  if (!out.ok) return void res.status(out.status).json({ error: out.error });
  res.json({ order: out.order });
});

// ── Admin: greenlight lanes as templates ────────────────────────────────────

const admin = Router();
admin.use(requireAdmin);

/** Proven (active) pipeline lanes whose playbook can be a template, with their template if greenlit. */
admin.get("/lanes", async (_req, res) => {
  const lanes = await db
    .select()
    .from(autotradeStrategiesTable)
    .where(and(eq(autotradeStrategiesTable.managed, true), eq(autotradeStrategiesTable.stage, "active")));
  const templates = await db.select().from(memberLaneTemplatesTable).where(isNull(memberLaneTemplatesTable.withdrawnAt));
  res.json({
    lanes: lanes
      .filter((l) => l.playbook && templatePlaybookAllowed(l.playbook))
      .map((l) => ({
        id: l.id,
        symbol: l.symbol,
        playbook: l.playbook,
        name: playbookByKey(l.playbook!)?.name ?? l.playbook,
        timeframe: l.timeframe,
        stage: l.stage,
        stageReason: l.stageReason,
        stats: l.stats,
        template: templates.find((t) => t.sourceStrategyId === l.id && t.published) ?? null,
      })),
    note: "Only active lanes on single-timeframe playbooks (15m / 1H) can be greenlit. Pattern and 5m playbooks aren't offered as templates yet.",
  });
});

admin.get("/templates", async (_req, res) => {
  res.json({ templates: await db.select().from(memberLaneTemplatesTable).orderBy(desc(memberLaneTemplatesTable.publishedAt)) });
});

admin.post("/templates", async (req, res) => {
  const b = (req.body ?? {}) as Record<string, unknown>;
  const [lane] = typeof b.strategyId === "string" ? await db.select().from(autotradeStrategiesTable).where(eq(autotradeStrategiesTable.id, b.strategyId)).limit(1) : [];
  if (!lane || !lane.managed || !lane.playbook) return void bad(res, "Lane not found", 404);
  if (lane.stage !== "active") return void bad(res, `Only active lanes can be greenlit (this one is ${lane.stage})`, 409);
  const pb = playbookByKey(lane.playbook);
  if (!pb || !templatePlaybookAllowed(lane.playbook)) return void bad(res, "This playbook can't be offered as a template yet", 409);
  const existing = await db
    .select()
    .from(memberLaneTemplatesTable)
    .where(and(eq(memberLaneTemplatesTable.sourceStrategyId, lane.id), eq(memberLaneTemplatesTable.published, true)))
    .limit(1);
  if (existing.length) return void bad(res, "Already greenlit", 409);
  const rules = { timeframe: pb.timeframe, direction: "both", entry: [{ kind: "playbook", key: pb.key }], exits: { stop: { kind: "playbook" } } };
  const v = validateRules(rules, { allowPlaybook: true });
  if (!v.ok) return void bad(res, v.errors.join("; "), 500);
  const title = typeof b.title === "string" && b.title.trim() ? b.title.trim().slice(0, 60) : `${pb.name} (${pb.timeframe})`;
  const description =
    typeof b.description === "string" && b.description.trim()
      ? b.description.trim().slice(0, 500)
      : `The ${pb.name} playbook on ${pb.timeframe} bars, with the playbook's own stop and target. Graded on ${lane.symbol}; copy it, review every rule and choose your own tickers.`;
  const id = randomUUID();
  await db.insert(memberLaneTemplatesTable).values({
    id,
    sourceStrategyId: lane.id,
    playbook: pb.key,
    gradedSymbol: lane.symbol,
    title,
    description,
    rules: v.rules,
    stats: (lane.stats as object | null) ?? null,
    published: true,
    publishedBy: uid(req),
  });
  res.json({ template: (await db.select().from(memberLaneTemplatesTable).where(eq(memberLaneTemplatesTable.id, id)))[0] });
});

/** Withdraw: hidden from the catalog. Members' copies are theirs and stay as they are. */
admin.post("/templates/:id/withdraw", async (req, res) => {
  const [t] = await db
    .update(memberLaneTemplatesTable)
    .set({ published: false, withdrawnAt: new Date() })
    .where(eq(memberLaneTemplatesTable.id, String(req.params.id)))
    .returning();
  if (!t) return void bad(res, "Not found", 404);
  res.json({ template: t });
});

admin.post("/credits/grant", async (req, res) => {
  const b = (req.body ?? {}) as Record<string, unknown>;
  const credits = Number(b.credits);
  if (!Number.isInteger(credits) || credits < 1 || credits > 1000) return void bad(res, "credits must be 1–1000");
  const email = typeof b.email === "string" ? b.email.trim().toLowerCase() : "";
  const [u] = email ? await db.select({ id: usersTable.id }).from(usersTable).where(eq(usersTable.email, email)).limit(1) : [];
  if (!u) return void bad(res, "No member with that email", 404);
  await grantCredits(u.id, credits, typeof b.note === "string" ? b.note : "admin grant");
  res.json({ ok: true, balance: await creditBalance(u.id) });
});

router.use("/admin", admin);

startMemberRunner();

export default router;
