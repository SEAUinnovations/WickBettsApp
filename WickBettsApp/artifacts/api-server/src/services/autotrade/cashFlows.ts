// Deposits and withdrawals per broker account, found from cash changes the
// bot's own closed trades don't explain. Pure step in cashFlowStep (tested);
// trackCashFlows applies it to the account row.
//
//   unexplained = cash − baseline − realized P&L since the baseline
//                 − (deposits − withdrawals − the same at the baseline)
// An unexplained change of at least max($5, 1% of cash) is recorded only when a
// second read (5+ minutes later) sees about the same amount, so a trade row
// written a moment late isn't mistaken for a deposit. The first cash seen is
// the first deposit.

import { randomUUID } from "node:crypto";
import { and, eq, gte, sql } from "drizzle-orm";
import { db, autotradeAccountsTable, autotradeTradesTable, type AutotradeAccount } from "../../lib/db.js";
import { logEvent } from "./runner.js";

export interface FlowState {
  baselineUsd: number | null;
  /** deposits − withdrawals at the baseline; null = the baseline cash (first read). */
  flowsAtBaselineUsd?: number | null;
  depositsUsd: number | null;
  withdrawalsUsd: number | null;
  pending: { amount: number; at: number } | null;
}

export type FlowStep =
  | { kind: "init"; baselineUsd: number; depositsUsd: number; withdrawalsUsd: number; flowsAtBaselineUsd: number }
  | { kind: "none"; clearPending: boolean }
  | { kind: "pending"; pending: { amount: number; at: number } }
  | { kind: "deposit" | "withdrawal"; amount: number; depositsUsd: number; withdrawalsUsd: number };

export function cashFlowStep(state: FlowState, cash: number, realizedSinceBaseline: number, now: number): FlowStep {
  if (state.depositsUsd === null) return { kind: "init", baselineUsd: cash, depositsUsd: cash, withdrawalsUsd: 0, flowsAtBaselineUsd: cash };
  // Totals set by you before any balance was read: start counting from this cash, totals kept.
  if (state.baselineUsd === null) return { kind: "init", baselineUsd: cash, depositsUsd: state.depositsUsd, withdrawalsUsd: state.withdrawalsUsd ?? 0, flowsAtBaselineUsd: state.depositsUsd - (state.withdrawalsUsd ?? 0) };
  const deposits = state.depositsUsd;
  const withdrawals = state.withdrawalsUsd ?? 0;
  // Flows recorded since the baseline.
  const recorded = deposits - withdrawals - (state.flowsAtBaselineUsd ?? state.baselineUsd);
  const unexplained = cash - state.baselineUsd - realizedSinceBaseline - recorded;
  const thr = Math.max(5, Math.abs(cash) * 0.01);
  if (Math.abs(unexplained) < thr) return { kind: "none", clearPending: state.pending !== null };
  const p = state.pending;
  if (!p || Math.abs(p.amount - unexplained) >= thr) return { kind: "pending", pending: { amount: unexplained, at: now } };
  if (now - p.at < 5 * 60_000) return { kind: "none", clearPending: false };
  const amount = Math.round(Math.abs(unexplained) * 100) / 100;
  return unexplained > 0
    ? { kind: "deposit", amount, depositsUsd: Math.round((deposits + amount) * 100) / 100, withdrawalsUsd: withdrawals }
    : { kind: "withdrawal", amount, depositsUsd: deposits, withdrawalsUsd: Math.round((withdrawals + amount) * 100) / 100 };
}

/**
 * Applies one read of the account's cash balance. Returns the deposit (+) or
 * withdrawal (−) it confirmed, so the caller can move the session start and the
 * risk peak with it (money moved in or out is never a trading gain or loss); else 0.
 */
export async function trackCashFlows(acct: AutotradeAccount, cash: number | null, now = new Date()): Promise<number> {
  if (cash === null || !Number.isFinite(cash)) return 0;
  const a = acct as AutotradeAccount & { cashBaselineUsd?: number | null; cashBaselineAt?: Date | null; flowsAtBaselineUsd?: number | null; depositsUsd?: number | null; withdrawalsUsd?: number | null; pendingCashFlow?: { amount: number; at: number } | null };
  let realized = 0;
  if (a.cashBaselineAt) {
    const [r] = (await db
      .select({ pnl: sql<number>`coalesce(sum(${autotradeTradesTable.pnl}), 0)` })
      .from(autotradeTradesTable)
      .where(and(eq(autotradeTradesTable.accountId, acct.id), gte(autotradeTradesTable.closedAt, a.cashBaselineAt)))) as Array<{ pnl: number }>;
    realized = Number(r?.pnl ?? 0);
  }
  const step = cashFlowStep({ baselineUsd: a.cashBaselineUsd ?? null, flowsAtBaselineUsd: a.flowsAtBaselineUsd ?? null, depositsUsd: a.depositsUsd ?? null, withdrawalsUsd: a.withdrawalsUsd ?? null, pending: a.pendingCashFlow ?? null }, cash, realized, now.getTime());
  const set = (v: Record<string, unknown>) => db.update(autotradeAccountsTable).set(v as any).where(eq(autotradeAccountsTable.id, acct.id));
  if (step.kind === "init") await set({ cashBaselineUsd: step.baselineUsd, cashBaselineAt: now, flowsAtBaselineUsd: step.flowsAtBaselineUsd, depositsUsd: step.depositsUsd, withdrawalsUsd: step.withdrawalsUsd, pendingCashFlow: null });
  else if (step.kind === "pending") await set({ pendingCashFlow: step.pending });
  else if (step.kind === "none") {
    if (step.clearPending) await set({ pendingCashFlow: null });
  } else {
    const signed = step.kind === "deposit" ? step.amount : -step.amount;
    const since = a.cashBaselineAt;
    const closedSince = since
      ? ((await db
          .select({ id: autotradeTradesTable.id, estimated: autotradeTradesTable.estimated, closedAt: autotradeTradesTable.closedAt })
          .from(autotradeTradesTable)
          .where(and(eq(autotradeTradesTable.accountId, acct.id), gte(autotradeTradesTable.closedAt, since)))) as Array<{ id: string; estimated: boolean; closedAt: Date }>)
      : [];
    // A close still waiting for its real fills (they usually arrive within a minute or two): wait for them.
    if (closedSince.some((t) => t.estimated && now.getTime() - new Date(t.closedAt).getTime() < 15 * 60_000)) return 0;
    if (closedSince.length) {
      // The bot traded since the last check: a gap its trades' real fills don't explain is fees, swaps or
      // trades it didn't record, not a deposit or withdrawal. Shown as its own line; trades keep their real results.
      await insertUnmatched(acct, signed, "Cash moved this much more than the recorded trades explain: fees, swaps, or trades the bot didn't record.", now);
      const flows = (a.depositsUsd ?? 0) - (a.withdrawalsUsd ?? 0);
      await set({ cashBaselineUsd: cash, cashBaselineAt: new Date(now.getTime() + 1), flowsAtBaselineUsd: flows, pendingCashFlow: null });
      return 0;
    }
    await set({ depositsUsd: step.depositsUsd, withdrawalsUsd: step.withdrawalsUsd, pendingCashFlow: null });
    await logEvent({ accountId: acct.id, kind: "settings", message: `${step.kind === "deposit" ? "Deposit" : "Withdrawal"} of $${step.amount.toFixed(2)} seen in the cash balance: the session start and the risk peak move with it, so it isn't counted as profit or loss` });
    return signed;
  }
  return 0;
}

/**
 * Spreads a cash gap across trades whose P&L was estimated, weighted by the size
 * of each estimate (equal shares when the estimates are all ~0). Pure; tested.
 */
export function spreadCorrection(trades: Array<{ id: string; pnl: number | null }>, gap: number): Array<{ id: string; pnl: number }> {
  const w = trades.map((t) => Math.abs(t.pnl ?? 0) + 1);
  const total = w.reduce((s, x) => s + x, 0);
  let left = Math.round(gap * 100);
  return trades.map((t, i) => {
    const share = i === trades.length - 1 ? left : Math.round((gap * 100 * w[i]!) / total);
    left -= share;
    return { id: t.id, pnl: Math.round(((t.pnl ?? 0) * 100 + share)) / 100 };
  });
}

/**
 * A cash change no recorded trade explains, as its own journal line (it counts in
 * the day's P&L and totals; no trade's result is changed to absorb it).
 */
export async function insertUnmatched(acct: AutotradeAccount, amount: number, why: string, now = new Date(), extraMeta: Record<string, unknown> = {}): Promise<void> {
  await db.insert(autotradeTradesTable).values({
    id: randomUUID(),
    accountId: acct.id,
    strategyId: null,
    positionId: `unmatched:${randomUUID()}`,
    symbol: null,
    side: "adjust",
    lots: null,
    entryPrice: 0,
    exitPrice: null,
    pnl: Number(amount.toFixed(2)),
    currency: acct.currency,
    exitReason: "unmatched",
    estimated: false,
    why,
    meta: { unmatched: true, ...extraMeta },
    openedAt: now,
    closedAt: now,
  } as any);
  await logEvent({ accountId: acct.id, kind: "settings", message: `Unmatched cash change ${amount >= 0 ? "+" : "−"}$${Math.abs(amount).toFixed(2)}: ${why}` });
}
