// Member bot runner (paper). Every 2 minutes:
//   1. expires proposals nobody answered;
//   2. for each enabled placement of an ADOPTED strategy, checks the last
//      closed bar for a signal and, if there is one, creates a PROPOSAL with
//      the order preview and pushes it to the member. Nothing is filled here.
//   3. walks every approved (open) paper position: stop, target, break-even,
//      trailing, time and session exits; closes it and books the P&L.
// Fills happen only when the member approves (approveOrder below).
//
// The admin auto-trader (services/autotrade) is separate and stays fully
// automated. Member bots never place broker orders: paper only. If live
// member trading is ever added it still goes through approveOrder.
//
// Kill switch: MEMBER_BOTS_ENABLED=false stops proposals and position walking.

import { randomUUID } from "node:crypto";
import { and, eq, inArray, lt } from "drizzle-orm";
import { Expo, type ExpoPushMessage } from "expo-server-sdk";
import {
  db,
  memberOrdersTable,
  memberPlacementsTable,
  memberProfilesTable,
  memberDataFeedsTable,
  memberStrategiesTable,
  subscriptionsTable,
  usersTable,
  type MemberDataFeed,
  type MemberOrder,
} from "../../lib/db.js";
import { autotraderAccess } from "../../lib/autotraderAccess.js";
import { logger } from "../../lib/logger.js";
import { sendExpoPush } from "../../utils/pushNotifications.js";
import { escapeHtml, sendEmail, wrapHtml } from "../../utils/emailNotifications.js";
import { fetchYahooIntervalBars } from "../intradayData.js";
import { decryptSecret } from "../../lib/secretBox.js";
import { FeedError, feedBars, type FeedCreds, type FeedProvider } from "./dataFeeds.js";
import type { DailyBar } from "../technicalAnalysis.js";
import { approvalCheck, pnlUsd, proposalTtlMs, splitClosed, walkPosition } from "./paper.js";
import { evaluateRules, orderPreview, paperQuantity, TF_MS, validateRules, type MemberRules, type Timeframe, type VBar } from "./rules.js";

export const TICK_MS = 120_000;
export const membersEnabled = () => process.env.MEMBER_BOTS_ENABLED !== "false";

// ── Bars ─────────────────────────────────────────────────────────────────────

const RANGE: Record<Timeframe, { interval: "15m" | "60m" | "1d"; signal: string; backtest: string }> = {
  "15m": { interval: "15m", signal: "5d", backtest: "60d" },
  "1H": { interval: "60m", signal: "60d", backtest: "2y" },
  "4H": { interval: "60m", signal: "60d", backtest: "2y" },
  "1D": { interval: "1d", signal: "2y", backtest: "5y" },
};

const toBar = (b: DailyBar): VBar => ({ t: Date.parse(b.date), o: b.open, h: b.high, l: b.low, c: b.close, v: b.volume });

/** Groups hourly bars into 4-hour bars aligned to the UTC clock. */
export function toFourHour(bars: VBar[]): VBar[] {
  const out: VBar[] = [];
  for (const b of bars) {
    const t = Math.floor(b.t / 14_400_000) * 14_400_000;
    const cur = out[out.length - 1];
    if (cur && cur.t === t) {
      cur.h = Math.max(cur.h, b.h);
      cur.l = Math.min(cur.l, b.l);
      cur.c = b.c;
      cur.v = (cur.v ?? 0) + (b.v ?? 0);
    } else out.push({ ...b, t });
  }
  return out;
}

const cache = new Map<string, { at: number; bars: VBar[] }>();

// ── The member's own data feed (dataFeeds.ts) ────────────────────────────────

const DAYS: Record<Timeframe, { signal: number; backtest: number }> = {
  "15m": { signal: 5, backtest: 60 },
  "1H": { signal: 60, backtest: 730 },
  "4H": { signal: 60, backtest: 730 },
  "1D": { signal: 730, backtest: 1825 },
};
const feedCache = new Map<string, { at: number; creds: FeedCreds | null }>();
const fallbackNoted = new Map<string, number>();

/** The member's decrypted feed, cached a minute (null = none, or it's failing). */
export async function memberFeed(userId: string): Promise<FeedCreds | null> {
  const hit = feedCache.get(userId);
  if (hit && Date.now() - hit.at < 60_000) return hit.creds;
  const [row] = (await db.select().from(memberDataFeedsTable).where(eq(memberDataFeedsTable.userId, userId)).limit(1)) as MemberDataFeed[];
  let creds: FeedCreds | null = null;
  if (row && row.status !== "error") {
    try {
      creds = { provider: row.provider as FeedProvider, key: decryptSecret(row.keyCiphertext), secret: row.secretCiphertext ? decryptSecret(row.secretCiphertext) : null, plan: row.plan };
    } catch {
      creds = null;
    }
  }
  feedCache.set(userId, { at: Date.now(), creds });
  return creds;
}

export function forgetMemberFeed(userId: string): void {
  feedCache.delete(userId);
  for (const k of cache.keys()) if (k.startsWith(`${userId}|`)) cache.delete(k);
}

/** The shared source (Yahoo): delayed for most markets, used when a member has no feed. */
async function sharedBars(symbol: string, tf: Timeframe, purpose: "signal" | "backtest"): Promise<VBar[]> {
  const r = RANGE[tf];
  return (await fetchYahooIntervalBars(symbol, r.interval, purpose === "signal" ? r.signal : r.backtest)).map(toBar).filter((b) => Number.isFinite(b.t));
}

/**
 * Bars for a member ticker (Yahoo symbols: AAPL, SPY, ES=F, BTC-USD…). With the
 * member's own data key, from their provider; a market their provider doesn't
 * carry falls back to the shared source, and a rejected key is marked failing
 * (the member sees it) and falls back too. Cached for a minute.
 */
export async function memberBars(symbol: string, tf: Timeframe, purpose: "signal" | "backtest", userId?: string | null): Promise<VBar[]> {
  const feed = userId ? await memberFeed(userId) : null;
  const key = `${feed ? userId : "shared"}|${symbol}|${tf}|${purpose}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < 60_000) return hit.bars;
  let bars: VBar[] | null = null;
  if (feed && userId) {
    try {
      bars = await feedBars(feed, symbol, tf === "15m" ? "15m" : tf === "1D" ? "1d" : "60m", DAYS[tf][purpose]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (err instanceof FeedError && err.kind === "auth") {
        await db.update(memberDataFeedsTable).set({ status: "error", lastError: msg.slice(0, 300), updatedAt: new Date() }).where(eq(memberDataFeedsTable.userId, userId)).catch(() => undefined);
        forgetMemberFeed(userId);
      }
      const nk = `${userId}|${symbol}|${msg.slice(0, 40)}`;
      if (Date.now() - (fallbackNoted.get(nk) ?? 0) > 3_600_000) {
        fallbackNoted.set(nk, Date.now());
        logger.warn(`[members] ${userId} ${symbol}: own data feed failed (${msg}); using the shared source`);
      }
      bars = null;
    }
  }
  if (!bars) bars = await sharedBars(symbol, tf, purpose);
  if (tf === "4H") bars = toFourHour(bars);
  cache.set(key, { at: Date.now(), bars });
  if (cache.size > 1000) cache.delete(cache.keys().next().value!);
  return bars;
}

/** Tests only: seed the bar cache. */
export function _primeBars(symbol: string, tf: Timeframe, bars: VBar[]): void {
  cache.set(`shared|${symbol}|${tf}|signal`, { at: Date.now(), bars });
}

export function normalizeSymbol(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim().toUpperCase();
  return /^[A-Z0-9^][A-Z0-9.\-=^]{0,14}$/.test(s) ? s : null;
}

// ── Notifications (to this member only) ──────────────────────────────────────

async function pushTo(userId: string, title: string, body: string, data: Record<string, unknown>): Promise<void> {
  try {
    const [u] = await db.select({ token: usersTable.pushToken }).from(usersTable).where(eq(usersTable.id, userId)).limit(1);
    if (!u?.token || !Expo.isExpoPushToken(u.token)) return;
    const msg: ExpoPushMessage = { to: u.token, sound: "default", title, body, data, priority: "high" };
    await sendExpoPush([msg], "member_order");
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err) }, "[members] push failed");
  }
}

/**
 * Email to the address the member signed up with. Trade approvals need an answer before they
 * expire, so they go by email as well as push (a member without the app, or with push off,
 * still sees them).
 */
async function emailTo(userId: string, subject: string, lines: string[], path: string, cta: string): Promise<void> {
  try {
    const [u] = await db.select({ email: usersTable.email }).from(usersTable).where(eq(usersTable.id, userId)).limit(1);
    if (!u?.email) return;
    const html = wrapHtml(subject, lines.map((l) => `<p>${escapeHtml(l)}</p>`).join(""), cta, path, "You're receiving this because your WickBetts Auto Trader asks for your approval before each order.");
    const r = await sendEmail({ to: u.email, subject, html, text: lines.join("\n\n") });
    if (!r.ok) logger.warn({ userId, error: r.error }, "[members] approval email not sent");
  } catch (err) {
    logger.warn({ err: err instanceof Error ? err.message : String(err) }, "[members] approval email failed");
  }
}

// ── Proposals ────────────────────────────────────────────────────────────────

async function proposeFor(p: { placementId: string; userId: string; strategyId: string; symbol: string; lastSignalBarTime: number | null; rules: MemberRules; riskLevel: string | null; balance: number }, now: number): Promise<void> {
  const bars = await memberBars(p.symbol, p.rules.timeframe, "signal", p.userId);
  const { closed } = splitClosed(bars, p.rules.timeframe, now);
  if (closed.length < 30) return;
  const last = closed[closed.length - 1]!;
  if (p.lastSignalBarTime !== null && last.t <= p.lastSignalBarTime) return;
  // Only the newest bar counts: no proposals for signals from bars that closed a while ago.
  if (now - (last.t + TF_MS[p.rules.timeframe]) > TF_MS[p.rules.timeframe]) return;
  const idea = evaluateRules(closed, p.rules, p.symbol);
  await db.update(memberPlacementsTable).set({ lastSignalBarTime: last.t }).where(eq(memberPlacementsTable.id, p.placementId));
  if (!idea) return;

  // One live idea per placement: skip while a proposal is pending or a position is open.
  const busy = await db
    .select({ id: memberOrdersTable.id })
    .from(memberOrdersTable)
    .where(and(eq(memberOrdersTable.placementId, p.placementId), inArray(memberOrdersTable.status, ["pending", "open"])))
    .limit(1);
  if (busy.length) return;

  const size = paperQuantity(p.balance, p.riskLevel, idea.stopDistance);
  if (!size) return;
  const dir = idea.side === "buy" ? 1 : -1;
  const entry = idea.referencePrice;
  const stop = entry - dir * idea.stopDistance;
  const target = idea.targetDistance ? entry + dir * idea.targetDistance : null;
  const id = randomUUID();
  await db.insert(memberOrdersTable).values({
    id,
    userId: p.userId,
    placementId: p.placementId,
    strategyId: p.strategyId,
    symbol: p.symbol,
    side: idea.side,
    entry,
    stop,
    target,
    quantity: size.quantity,
    riskUsd: size.riskUsd,
    preview: orderPreview(idea.side, entry, idea.stopDistance, idea.targetDistance),
    reason: idea.reason,
    status: "pending",
    expiresAt: new Date(now + proposalTtlMs(p.rules.timeframe)),
    maxHoldBars: p.rules.exits.timeExitBars ?? null,
  });
  const title = `Approve? ${idea.side === "buy" ? "BUY" : "SELL"} ${size.quantity} ${p.symbol}`;
  const line = `Stop ${stop.toFixed(2)}${target ? ` · target ${target.toFixed(2)}` : ""} · risk $${size.riskUsd.toFixed(0)} (paper).`;
  const mins = Math.round(proposalTtlMs(p.rules.timeframe) / 60_000);
  await Promise.all([
    pushTo(p.userId, title, `${line} Tap to approve or skip.`, { type: "member_order", orderId: id }),
    emailTo(
      p.userId,
      `WickBetts: ${title}`,
      [`Your bot found a ${idea.side === "buy" ? "long" : "short"} on ${p.symbol} and needs your approval.`, `Entry ~${entry.toFixed(2)} · ${line}`, idea.reason, `Approve or skip it in the app within ${mins} minutes; after that it's skipped.`],
      "/member-bot",
      "Review the trade",
    ),
  ]);
}

// ── Approve / reject / close (called from routes) ────────────────────────────

export type Decision = { ok: true; order: MemberOrder } | { ok: false; status: number; error: string };

async function ownOrder(userId: string, id: string): Promise<MemberOrder | null> {
  const [o] = await db.select().from(memberOrdersTable).where(and(eq(memberOrdersTable.id, id), eq(memberOrdersTable.userId, userId))).limit(1);
  return o ?? null;
}

async function latestPrice(symbol: string, tf: Timeframe, userId?: string | null): Promise<number | null> {
  // Never Alpaca here: its data is licensed for our own trading, not for members.
  // Members get real-time prices only through their own broker connection.
  // Approvals and manual closes want a fresh price: drop cached bars older than 15 seconds.
  for (const k of [`shared|${symbol}|${tf}|signal`, `${userId}|${symbol}|${tf}|signal`]) {
    const hit = cache.get(k);
    if (hit && Date.now() - hit.at > 15_000) cache.delete(k);
  }
  const bars = await memberBars(symbol, tf, "signal", userId);
  return bars.length ? bars[bars.length - 1]!.c : null;
}

async function rulesOfOrder(o: MemberOrder): Promise<MemberRules | null> {
  const [s] = await db.select({ rules: memberStrategiesTable.rules }).from(memberStrategiesTable).where(eq(memberStrategiesTable.id, o.strategyId)).limit(1);
  if (!s) return null;
  const v = validateRules(s.rules, { allowPlaybook: true });
  return v.ok ? v.rules : null;
}

/** The member's approval: re-checks the price, then fills on paper. */
export async function approveOrder(userId: string, id: string, now = Date.now()): Promise<Decision> {
  const o = await ownOrder(userId, id);
  if (!o) return { ok: false, status: 404, error: "Order not found" };
  if (o.status !== "pending") return { ok: false, status: 409, error: `This order is already ${o.status}` };
  const rules = await rulesOfOrder(o);
  if (!rules) return { ok: false, status: 409, error: "The strategy behind this order changed; it can't be filled" };
  const price = await latestPrice(o.symbol, rules.timeframe, o.userId);
  const check = approvalCheck({ side: o.side as "buy" | "sell", entry: o.entry, stop: o.stop, target: o.target, expiresAt: o.expiresAt }, price ?? NaN, now);
  if (!check.ok) {
    const [u] = await db
      .update(memberOrdersTable)
      .set({ status: check.status, decidedAt: new Date(now), exitReason: check.reason })
      .where(and(eq(memberOrdersTable.id, id), eq(memberOrdersTable.status, "pending")))
      .returning();
    return { ok: false, status: 409, error: u ? check.reason : "This order was already decided" };
  }
  const [filled] = await db
    .update(memberOrdersTable)
    .set({ status: "open", decidedAt: new Date(now), fillPrice: check.fill, filledAt: new Date(now), stop: check.stop, target: check.target, currentStop: check.stop, bestPrice: check.fill })
    .where(and(eq(memberOrdersTable.id, id), eq(memberOrdersTable.status, "pending")))
    .returning();
  if (!filled) return { ok: false, status: 409, error: "This order was already decided" };
  return { ok: true, order: filled };
}

export async function rejectOrder(userId: string, id: string): Promise<Decision> {
  const [o] = await db
    .update(memberOrdersTable)
    .set({ status: "rejected", decidedAt: new Date() })
    .where(and(eq(memberOrdersTable.id, id), eq(memberOrdersTable.userId, userId), eq(memberOrdersTable.status, "pending")))
    .returning();
  return o ? { ok: true, order: o } : { ok: false, status: 409, error: "Not a pending order" };
}

async function closePosition(o: MemberOrder, exitPrice: number, reason: string, at: Date): Promise<MemberOrder | null> {
  const pnl = pnlUsd(o.side as "buy" | "sell", o.fillPrice!, exitPrice, o.quantity);
  const [closed] = await db
    .update(memberOrdersTable)
    .set({ status: "closed", exitPrice, exitReason: reason, closedAt: at, pnlUsd: pnl })
    .where(and(eq(memberOrdersTable.id, o.id), eq(memberOrdersTable.status, "open")))
    .returning();
  if (!closed) return null;
  const [prof] = await db.select().from(memberProfilesTable).where(eq(memberProfilesTable.userId, o.userId)).limit(1);
  if (prof) await db.update(memberProfilesTable).set({ paperBalance: Number((prof.paperBalance + pnl).toFixed(2)), updatedAt: new Date() }).where(eq(memberProfilesTable.userId, o.userId));
  return closed;
}

/** The member closes an open paper position by hand at the last price. */
export async function closeOrderNow(userId: string, id: string): Promise<Decision> {
  const o = await ownOrder(userId, id);
  if (!o || o.status !== "open") return { ok: false, status: 409, error: "Not an open position" };
  const rules = await rulesOfOrder(o);
  const price = await latestPrice(o.symbol, rules?.timeframe ?? "1H", o.userId);
  if (!price) return { ok: false, status: 503, error: "No current price; try again shortly" };
  const c = await closePosition(o, price, "manual", new Date());
  return c ? { ok: true, order: c } : { ok: false, status: 409, error: "Already closed" };
}

// ── Tick ─────────────────────────────────────────────────────────────────────

async function walkOpen(now: number): Promise<void> {
  const open = await db.select().from(memberOrdersTable).where(eq(memberOrdersTable.status, "open"));
  for (const o of open) {
    try {
      const rules = await rulesOfOrder(o);
      if (!rules || o.fillPrice === null || !o.filledAt) continue;
      const bars = await memberBars(o.symbol, rules.timeframe, "signal", o.userId);
      const { closed, forming } = splitClosed(bars, rules.timeframe, now);
      const initialStop = o.stop; // the stop set at the fill
      const w = walkPosition({ side: o.side as "buy" | "sell", fill: o.fillPrice, initialStop, target: o.target, filledAt: o.filledAt.getTime() }, rules, closed, forming);
      if (w.exit) {
        const c = await closePosition(o, w.exit.price, w.exit.reason, new Date(Math.min(now, w.exit.at)));
        if (c) await pushTo(o.userId, `Closed ${o.symbol} (${w.exit.reason.replace("_", " ")})`, `Paper P&L ${c.pnlUsd! >= 0 ? "+" : "−"}$${Math.abs(c.pnlUsd!).toFixed(2)}`, { type: "member_order", orderId: o.id });
      } else if (w.stop !== o.currentStop || w.best !== o.bestPrice) {
        await db.update(memberOrdersTable).set({ currentStop: w.stop, bestPrice: w.best }).where(eq(memberOrdersTable.id, o.id));
      }
    } catch (err) {
      logger.warn({ err: err instanceof Error ? err.message : String(err), orderId: o.id }, "[members] position walk failed");
    }
  }
}

/** Which of these members currently have the Auto Trader (lib/autotraderAccess.ts). */
export async function usersWithAccess(userIds: string[]): Promise<Set<string>> {
  if (!userIds.length) return new Set();
  const [users, subs] = await Promise.all([
    db.select({ id: usersTable.id, role: usersTable.role }).from(usersTable).where(inArray(usersTable.id, userIds)),
    db.select().from(subscriptionsTable).where(inArray(subscriptionsTable.userId, userIds)),
  ]);
  return new Set(users.filter((u) => autotraderAccess(u, subs.filter((x) => x.userId === u.id)).access).map((u) => u.id));
}

async function proposeAll(now: number): Promise<void> {
  const rows = await db
    .select({
      placementId: memberPlacementsTable.id,
      userId: memberPlacementsTable.userId,
      strategyId: memberPlacementsTable.strategyId,
      symbol: memberPlacementsTable.symbol,
      lastSignalBarTime: memberPlacementsTable.lastSignalBarTime,
      rules: memberStrategiesTable.rules,
      riskLevel: memberProfilesTable.riskLevel,
      balance: memberProfilesTable.paperBalance,
    })
    .from(memberPlacementsTable)
    .innerJoin(memberStrategiesTable, eq(memberStrategiesTable.id, memberPlacementsTable.strategyId))
    .innerJoin(memberProfilesTable, eq(memberProfilesTable.userId, memberPlacementsTable.userId))
    .where(and(eq(memberPlacementsTable.enabled, true), eq(memberStrategiesTable.status, "adopted")));
  // Only members with the Auto Trader (base plan + add-on, or admins) get new
  // proposals. Positions already open keep being managed to their stop/target.
  const allowed = await usersWithAccess([...new Set(rows.map((r) => r.userId))]);
  for (const r of rows) {
    if (!allowed.has(r.userId)) continue;
    const v = validateRules(r.rules, { allowPlaybook: true });
    if (!v.ok) continue;
    try {
      await proposeFor({ ...r, rules: v.rules }, now);
    } catch (err) {
      logger.warn({ err: err instanceof Error ? err.message : String(err), placementId: r.placementId }, "[members] proposal check failed");
    }
  }
}

let running = false;
export const memberRunnerStatus = { lastTickAt: null as number | null, lastError: null as string | null };

export async function runMemberTick(now = Date.now()): Promise<void> {
  if (running || !membersEnabled()) return;
  running = true;
  try {
    await db
      .update(memberOrdersTable)
      .set({ status: "expired", decidedAt: new Date(now) })
      .where(and(eq(memberOrdersTable.status, "pending"), lt(memberOrdersTable.expiresAt, new Date(now))));
    await walkOpen(now);
    await proposeAll(now);
    memberRunnerStatus.lastTickAt = now;
    memberRunnerStatus.lastError = null;
  } catch (err) {
    memberRunnerStatus.lastError = err instanceof Error ? err.message : String(err);
    logger.warn({ err: memberRunnerStatus.lastError }, "[members] tick failed");
  } finally {
    running = false;
  }
}

let timer: NodeJS.Timeout | null = null;
export function startMemberRunner(): void {
  if (timer) return;
  timer = setInterval(() => void runMemberTick(), TICK_MS);
  timer.unref?.();
}
