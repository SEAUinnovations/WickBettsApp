// AI lane-builder credits. Members buy packs through Stripe (one-time
// payments) and spend credits on AI builder runs: creating a lane and editing
// one. The ledger is append-only; the balance is the sum of its rows. A run
// that fails on our side is refunded automatically.
//
// Prices are the owner's to set (Railway variables), so the charge can track
// the inference cost plus margin:
//   MEMBER_CREDIT_PACKS        JSON [{ "id": "p10", "credits": 10, "usdCents": 999 }, ...]
//   MEMBER_CREDIT_COST_CREATE  credits per new lane (default 5)
//   MEMBER_CREDIT_COST_EDIT    credits per edit (default 2)

import { randomUUID } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import { db, memberCreditLedgerTable } from "../../lib/db.js";

export interface CreditPack {
  id: string;
  credits: number;
  usdCents: number;
}

export const DEFAULT_PACKS: CreditPack[] = [
  { id: "p10", credits: 10, usdCents: 999 },
  { id: "p30", credits: 30, usdCents: 2499 },
  { id: "p75", credits: 75, usdCents: 4999 },
];

/** Parses MEMBER_CREDIT_PACKS; falls back to the defaults on anything malformed. */
export function parsePacks(raw: string | undefined): CreditPack[] {
  if (!raw?.trim()) return DEFAULT_PACKS;
  try {
    const v = JSON.parse(raw) as unknown;
    if (!Array.isArray(v)) return DEFAULT_PACKS;
    const packs = v
      .map((p) => p as Record<string, unknown>)
      .filter((p) => typeof p.id === "string" && /^[a-z0-9_-]{1,20}$/i.test(p.id) && Number.isInteger(p.credits) && (p.credits as number) > 0 && (p.credits as number) <= 10_000 && Number.isInteger(p.usdCents) && (p.usdCents as number) >= 50)
      .map((p) => ({ id: p.id as string, credits: p.credits as number, usdCents: p.usdCents as number }));
    return packs.length ? packs : DEFAULT_PACKS;
  } catch {
    return DEFAULT_PACKS;
  }
}

const intEnv = (v: string | undefined, d: number) => {
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 && n <= 1000 ? n : d;
};

export function creditPricing() {
  return {
    packs: parsePacks(process.env.MEMBER_CREDIT_PACKS),
    costs: {
      create: intEnv(process.env.MEMBER_CREDIT_COST_CREATE, 5),
      edit: intEnv(process.env.MEMBER_CREDIT_COST_EDIT, 2),
    },
  };
}

export async function creditBalance(userId: string): Promise<number> {
  const [row] = await db
    .select({ total: sql<number>`coalesce(sum(${memberCreditLedgerTable.delta}), 0)::int` })
    .from(memberCreditLedgerTable)
    .where(eq(memberCreditLedgerTable.userId, userId));
  return Number(row?.total ?? 0);
}

/** Credits the member has been given in total: bought, granted, less any reversed payment. The meter's full mark. */
export async function creditsFunded(userId: string): Promise<number> {
  const [row] = await db
    .select({ total: sql<number>`coalesce(sum(${memberCreditLedgerTable.delta}) filter (where ${memberCreditLedgerTable.reason} in ('purchase', 'admin_grant', 'stripe_reversal')), 0)::int` })
    .from(memberCreditLedgerTable)
    .where(eq(memberCreditLedgerTable.userId, userId));
  return Math.max(0, Number(row?.total ?? 0));
}

export async function creditHistory(userId: string, limit = 50) {
  return db
    .select()
    .from(memberCreditLedgerTable)
    .where(eq(memberCreditLedgerTable.userId, userId))
    .orderBy(desc(memberCreditLedgerTable.createdAt))
    .limit(limit);
}

/**
 * Spends credits if the balance covers them. Serialized per member with a
 * transaction-scoped advisory lock, so two runs at once can't overspend.
 */
export async function spendCredits(userId: string, amount: number, reason: "ai_create" | "ai_edit", ref: string): Promise<{ ok: true; balance: number } | { ok: false; balance: number }> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"member_credits:" + userId}))`);
    const [row] = await tx
      .select({ total: sql<number>`coalesce(sum(${memberCreditLedgerTable.delta}), 0)::int` })
      .from(memberCreditLedgerTable)
      .where(eq(memberCreditLedgerTable.userId, userId));
    const balance = Number(row?.total ?? 0);
    if (balance < amount) return { ok: false as const, balance };
    if (amount > 0) await tx.insert(memberCreditLedgerTable).values({ id: randomUUID(), userId, delta: -amount, reason, ref });
    return { ok: true as const, balance: balance - amount };
  });
}

export async function refundCredits(userId: string, amount: number, ref: string): Promise<void> {
  if (amount <= 0) return;
  await db.insert(memberCreditLedgerTable).values({ id: randomUUID(), userId, delta: amount, reason: "refund", ref });
}

/** Credits a completed Stripe checkout once (unique on session id + reason). */
export async function creditPurchase(p: { userId: string; credits: number; packId: string; sessionId: string; paymentIntentId: string | null }): Promise<boolean> {
  const rows = await db
    .insert(memberCreditLedgerTable)
    .values({ id: randomUUID(), userId: p.userId, delta: p.credits, reason: "purchase", ref: p.packId, stripeSessionId: p.sessionId, paymentIntentId: p.paymentIntentId })
    .onConflictDoNothing()
    .returning({ id: memberCreditLedgerTable.id });
  return rows.length > 0;
}

/**
 * A refunded or disputed credit purchase: takes back what's left of those
 * credits (never below zero). Keyed on the purchase's payment intent.
 */
export async function reverseCreditPurchase(paymentIntentId: string): Promise<void> {
  const [purchase] = await db
    .select()
    .from(memberCreditLedgerTable)
    .where(and(eq(memberCreditLedgerTable.paymentIntentId, paymentIntentId), eq(memberCreditLedgerTable.reason, "purchase")))
    .limit(1);
  if (!purchase || !purchase.stripeSessionId) return;
  await db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${"member_credits:" + purchase.userId}))`);
    const [row] = await tx
      .select({ total: sql<number>`coalesce(sum(${memberCreditLedgerTable.delta}), 0)::int` })
      .from(memberCreditLedgerTable)
      .where(eq(memberCreditLedgerTable.userId, purchase.userId));
    const take = Math.min(purchase.delta, Math.max(0, Number(row?.total ?? 0)));
    await tx
      .insert(memberCreditLedgerTable)
      .values({ id: randomUUID(), userId: purchase.userId, delta: -take, reason: "stripe_reversal", ref: paymentIntentId, stripeSessionId: purchase.stripeSessionId })
      .onConflictDoNothing();
  });
}

export async function grantCredits(userId: string, credits: number, note: string): Promise<void> {
  await db.insert(memberCreditLedgerTable).values({ id: randomUUID(), userId, delta: credits, reason: "admin_grant", ref: note.slice(0, 200) });
}
