// Daily trading session review (Dec 15): once the New York session ends (4:15 PM ET, weekdays), the
// live day is reviewed, saved for the journal and sent to the admins (push + email). Once per day.

import { randomUUID } from "node:crypto";
import { and, eq, gte, inArray, lte } from "drizzle-orm";
import { db, autotradeAccountsTable, autotradeEventsTable, autotradeTradesTable } from "../lib/db.js";
import { logger } from "../lib/logger.js";
import { notifyAdmins } from "../utils/adminAlerts.js";
import { buildSessionReview, reviewDue, type ReviewTrade } from "./sessionReview.js";

const TZ = "America/Chicago";
let timer: ReturnType<typeof setInterval> | null = null;

/** Midnight in Chicago for a YYYY-MM-DD date, as a Date. */
function chicagoMidnight(date: string): Date {
  const guess = new Date(`${date}T06:00:00Z`);
  const hour = Number(new Intl.DateTimeFormat("en-US", { timeZone: TZ, hour: "2-digit", hourCycle: "h23" }).format(guess));
  return new Date(guess.getTime() - hour * 3_600_000);
}

export async function reviewLiveDay(date: string, now = new Date()) {
  const from = chicagoMidnight(date);
  const to = new Date(Math.min(now.getTime(), from.getTime() + 86_400_000));
  const accounts = (await db.select().from(autotradeAccountsTable)) as any[];
  const live = accounts.filter((a) => a.environment === "live");
  if (!live.length) return null;
  const ids = live.map((a) => a.id);
  const label = new Map(live.map((a) => [a.id, a.label]));
  const trades = (await db
    .select()
    .from(autotradeTradesTable)
    .where(and(inArray(autotradeTradesTable.accountId, ids), gte(autotradeTradesTable.closedAt, from), lte(autotradeTradesTable.closedAt, to)))) as any[];
  const events = (await db
    .select({ accountId: autotradeEventsTable.accountId, kind: autotradeEventsTable.kind, message: autotradeEventsTable.message, payload: autotradeEventsTable.payload, at: autotradeEventsTable.createdAt })
    .from(autotradeEventsTable)
    .where(and(inArray(autotradeEventsTable.accountId, ids), inArray(autotradeEventsTable.kind, ["halt", "resume", "cash_flow"]), gte(autotradeEventsTable.createdAt, from), lte(autotradeEventsTable.createdAt, to)))) as any[];
  const rt: ReviewTrade[] = trades.map((t) => {
    const dir = t.side === "sell" ? -1 : 1;
    const r = t.risk && t.exitPrice !== null ? (dir * (t.exitPrice - t.entryPrice)) / t.risk : null;
    return {
      account: label.get(t.accountId) ?? "GenesisFX",
      live: true,
      symbol: t.symbol ?? "cash",
      pnlUsd: t.pnl,
      r,
      holdMinutes: (new Date(t.closedAt).getTime() - new Date(t.openedAt).getTime()) / 60_000,
      exitReason: t.exitReason ?? "closed",
      hand: /by hand/i.test(String(t.why ?? "")) || t.meta?.hand === true || t.meta?.owner === "hand",
      adjust: t.side === "adjust",
      grade: "C",
    };
  });
  const flows = events
    .filter((e) => e.kind === "cash_flow" && e.payload && (e.payload.kind === "deposit" || e.payload.kind === "withdrawal") && !(e.payload.source === "manual" && (e.payload.matched || e.payload.landed === false)))
    .map((e) => ({ account: label.get(e.accountId) ?? "GenesisFX", live: true, kind: e.payload.kind, amount: Number(e.payload.amount) }));
  const halts = events.filter((e) => e.kind === "halt" || e.kind === "resume").map((e) => ({ account: label.get(e.accountId) ?? "GenesisFX", kind: e.kind, message: e.message }));
  return { owner: live[0].id as string, review: buildSessionReview({ date, live: true, trades: rt, flows, events: halts }) };
}

async function maybeSend(now = new Date()): Promise<void> {
  const { due, date } = reviewDue(now);
  if (!due) return;
  const sent = (await db
    .select({ id: autotradeEventsTable.id })
    .from(autotradeEventsTable)
    .where(and(eq(autotradeEventsTable.kind, "session_review"), eq(autotradeEventsTable.message, `Session review ${date}`)))
    .limit(1)) as Array<{ id: string }>;
  if (sent.length) return;
  const out = await reviewLiveDay(date, now);
  if (!out) return;
  const { review } = out;
  await db.insert(autotradeEventsTable).values({ id: randomUUID(), accountId: out.owner, kind: "session_review", message: `Session review ${date}`, payload: review } as any);
  notifyAdmins({
    level: "info",
    title: `Session review · ${review.headline}`,
    body: [...review.lines.slice(0, 2), ...review.transfers.slice(0, 1)].join(" · ") || review.headline,
    details: [...review.lines, ...review.transfers, ...(review.lessons.length ? ["Lessons:", ...review.lessons.map((l) => `• ${l}`)] : []), "Add your own note in the journal under this day."],
    email: true,
    dedupeKey: `session-review:${date}`,
  } as any);
  logger.info(`[journal] session review for ${date} sent: ${review.headline}`);
}

export function startSessionReviews(): void {
  if (timer) return;
  timer = setInterval(() => void maybeSend().catch((err) => logger.warn(`[journal] session review: ${err instanceof Error ? err.message : String(err)}`)), 5 * 60_000);
}
