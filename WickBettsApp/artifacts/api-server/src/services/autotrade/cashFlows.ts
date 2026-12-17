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
import { and, desc, eq, gt, gte, isNotNull, isNull, or, sql } from "drizzle-orm";
import { db, autotradeAccountsTable, autotradeEventsTable, autotradeGoalsTable, autotradeTradesTable, type AutotradeAccount } from "../../lib/db.js";
import { logger } from "../../lib/logger.js";
import { riskStateOf } from "./autoRisk.js";
import { logEvent } from "./runner.js";
import { awaitingLanding, awaitingStep, flowThreshold, manualFlowLanded, matchesAuto, matchesAutoLoose, unexplainedCash, type FlowPayload } from "./cashFlowMath.js";
export { awaitingLanding, awaitingStep, flowThreshold, manualFlowLanded, matchesAuto, matchesAutoLoose, unexplainedCash };

import type { FlowState } from "./cashFlowMath.js";
export type { FlowState };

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
  const state: FlowState = { baselineUsd: a.cashBaselineUsd ?? null, flowsAtBaselineUsd: a.flowsAtBaselineUsd ?? null, depositsUsd: a.depositsUsd ?? null, withdrawalsUsd: a.withdrawalsUsd ?? null, pending: a.pendingCashFlow ?? null };
  const set = (v: Record<string, unknown>) => db.update(autotradeAccountsTable).set(v as any).where(eq(autotradeAccountsTable.id, acct.id));
  // Deposits / withdrawals logged by hand before the money showed up: hold until the cash catches up,
  // then hand back the amount so the session start and risk peak move at that moment.
  const waiting = await awaitingManualFlows(acct.id, now);
  if (waiting.length) {
    const sum = waiting.reduce((x, w) => x + w.signed, 0);
    const st = awaitingLanding(unexplainedCash(state, cash, realized), sum, cash);
    if (st?.kind === "wait") {
      if (state.pending) await set({ pendingCashFlow: null });
      return 0;
    }
    if (st?.kind === "landed") {
      // The broker moved more than was logged (e.g. $50 logged, $150.97 sent to the wallet): its figure
      // stands. The newest entry takes the difference, and the totals follow, so nothing is left over
      // to show up as a trading loss.
      const newest = waiting[waiting.length - 1]!;
      for (const w of waiting) {
        if (w === newest && st.extra !== 0) {
          const signed = Math.round((w.signed + st.extra) * 100) / 100;
          await markManualFlow(w.id, { ...w.payload, amount: Math.abs(signed), signed, loggedAmount: w.payload.amount, landed: true, landedAt: now.toISOString() });
        } else await markManualFlow(w.id, { ...w.payload, landed: true, landedAt: now.toISOString() });
      }
      if (st.extra !== 0) {
        const kindOut = newest.signed < 0;
        await set({
          ...(kindOut ? { withdrawalsUsd: Math.round(((state.withdrawalsUsd ?? 0) - st.extra) * 100) / 100 } : { depositsUsd: Math.round(((state.depositsUsd ?? 0) + st.extra) * 100) / 100 }),
          pendingCashFlow: null,
        });
        await logEvent({ accountId: acct.id, kind: "settings", message: `${kindOut ? "Withdrawal" : "Deposit"} logged as $${Math.abs(newest.signed).toFixed(2)}, the broker moved $${Math.abs(newest.signed + st.extra).toFixed(2)}: the broker's figure is used` });
      } else if (state.pending) await set({ pendingCashFlow: null });
      const total = Math.round((sum + st.extra) * 100) / 100;
      logger.info(`[autotrade] ${acct.label}: hand-logged cash flow of ${total.toFixed(2)} now in the cash`);
      return total;
    }
  }
  const step = cashFlowStep(state, cash, realized, now.getTime());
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
    await logEvent({ accountId: acct.id, kind: "cash_flow", payload: { source: "auto", kind: step.kind, amount: step.amount, signed }, message: `${step.kind === "deposit" ? "Deposit" : "Withdrawal"} of $${step.amount.toFixed(2)} seen in the cash balance: the session start and the risk peak move with it, so it isn't counted as profit or loss` });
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

// ── Deposits and withdrawals logged by hand (Journal → Deposit / Withdrawal) ──


/** How long a hand-logged flow waits for the cash before the detector takes over again. */
const AWAIT_MS = 24 * 3_600_000;

async function awaitingManualFlows(accountId: string, now: Date): Promise<Array<{ id: string; signed: number; payload: FlowPayload }>> {
  const rows = (await db
    .select({ id: autotradeEventsTable.id, payload: autotradeEventsTable.payload })
    .from(autotradeEventsTable)
    .where(and(eq(autotradeEventsTable.accountId, accountId), eq(autotradeEventsTable.kind, "cash_flow"), gte(autotradeEventsTable.createdAt, new Date(now.getTime() - AWAIT_MS))))) as Array<{ id: string; payload: FlowPayload | null }>;
  return rows.filter((r) => r.payload?.source === "manual" && r.payload.landed === false).map((r) => ({ id: r.id, signed: r.payload!.signed, payload: r.payload! }));
}

async function markManualFlow(id: string, payload: FlowPayload): Promise<void> {
  await db.update(autotradeEventsTable).set({ payload } as any).where(eq(autotradeEventsTable.id, id));
}

/**
 * Moves the live session start and the auto-risk peak by a deposit (+) or
 * withdrawal (−): money in or out is never a trading gain or loss, so a
 * withdrawal can't trip the loss limit or the drawdown halt.
 */
export async function rebaseForCashFlow(acct: AutotradeAccount, signed: number): Promise<number | null> {
  if (signed === 0 || acct.environment !== "live") return acct.dayStartEquity ?? null;
  const dayStartEquity = acct.dayStartEquity !== null && acct.dayStartEquity !== undefined ? Math.max(0, acct.dayStartEquity + signed) : null;
  const rs = riskStateOf((acct as { riskState?: unknown }).riskState);
  const next = rs.peakCash !== null && rs.peakCash !== undefined ? { ...rs, peakCash: Math.max(0, rs.peakCash + signed) } : rs;
  await db.update(autotradeAccountsTable).set({ ...(dayStartEquity !== null ? { dayStartEquity } : {}), riskState: next } as any).where(eq(autotradeAccountsTable.id, acct.id));
  // Goals measure trading progress: their starting equity moves too, so a withdrawal isn't a goal setback.
  await db
    .update(autotradeGoalsTable)
    .set({ startEquity: sql`greatest(0, ${autotradeGoalsTable.startEquity} + ${signed})`, updatedAt: new Date() } as any)
    .where(and(eq(autotradeGoalsTable.accountId, acct.id), isNotNull(autotradeGoalsTable.startEquity), or(isNull(autotradeGoalsTable.endsAt), gt(autotradeGoalsTable.endsAt, new Date()))))
    .catch((err: unknown) => logger.warn(`[autotrade] goal start for ${acct.label}: ${err instanceof Error ? err.message : String(err)}`));
  (acct as { riskState?: unknown }).riskState = next;
  if (dayStartEquity !== null) acct.dayStartEquity = dayStartEquity;
  return dayStartEquity;
}

/**
 * Logs a deposit or withdrawal by hand. Returns:
 *  matched  – the detector already caught it: that record is confirmed, nothing counted twice;
 *  landed   – already in the cash: counted now, session start and risk peak moved;
 *  awaiting – not in the cash yet: counted now; the session start moves when it shows up.
 */
export async function recordCashFlow(
  acct: AutotradeAccount,
  x: { kind: "deposit" | "withdrawal"; amount: number; note?: string | null },
  now = new Date(),
): Promise<{ status: "matched" | "landed" | "awaiting"; id: string }> {
  const amount = Math.round(x.amount * 100) / 100;
  const signed = x.kind === "deposit" ? amount : -amount;
  const note = x.note?.trim() ? x.note.trim().slice(0, 200) : null;
  const id = randomUUID();
  const label = `${x.kind === "deposit" ? "Deposit" : "Withdrawal"} of $${amount.toFixed(2)}`;
  const recent = (await db
    .select({ id: autotradeEventsTable.id, payload: autotradeEventsTable.payload, at: autotradeEventsTable.createdAt })
    .from(autotradeEventsTable)
    .where(and(eq(autotradeEventsTable.accountId, acct.id), eq(autotradeEventsTable.kind, "cash_flow"), gte(autotradeEventsTable.createdAt, new Date(now.getTime() - 3 * 86_400_000))))
    .orderBy(desc(autotradeEventsTable.createdAt))) as Array<{ id: string; payload: FlowPayload | null; at: Date }>;
  // Exact match first; else an unconfirmed one found in the last 24h that's bigger than what you typed
  // (the broker's figure stands, e.g. an internal transfer to the wallet logged with a different amount).
  const auto = recent.find((r) => matchesAuto(r.payload, x.kind, amount)) ?? recent.find((r) => matchesAutoLoose(r.payload, x.kind, amount, (r as { at?: Date }).at, now));
  if (auto) {
    await markManualFlow(auto.id, { ...auto.payload!, confirmedBy: id });
    await db.insert(autotradeEventsTable).values({ id, accountId: acct.id, kind: "cash_flow", message: `${label} logged by hand (matches the one found in the cash balance)${note ? `: ${note}` : ""}`, payload: { source: "manual", kind: x.kind, amount, signed, note, landed: true, matched: auto.id } satisfies FlowPayload });
    return { status: "matched", id };
  }
  const a = acct as AutotradeAccount & { cashBaselineUsd?: number | null; cashBaselineAt?: Date | null; flowsAtBaselineUsd?: number | null; depositsUsd?: number | null; withdrawalsUsd?: number | null };
  let realized = 0;
  if (a.cashBaselineAt) {
    const [r] = (await db
      .select({ pnl: sql<number>`coalesce(sum(${autotradeTradesTable.pnl}), 0)` })
      .from(autotradeTradesTable)
      .where(and(eq(autotradeTradesTable.accountId, acct.id), gte(autotradeTradesTable.closedAt, a.cashBaselineAt)))) as Array<{ pnl: number }>;
    realized = Number(r?.pnl ?? 0);
  }
  const cash = acct.lastCashBalance ?? null;
  const before = cash === null ? null : unexplainedCash({ baselineUsd: a.cashBaselineUsd ?? null, flowsAtBaselineUsd: a.flowsAtBaselineUsd ?? null, depositsUsd: a.depositsUsd ?? null, withdrawalsUsd: a.withdrawalsUsd ?? null, pending: null }, cash, realized);
  const landed = cash === null ? true : manualFlowLanded(before, signed, cash);
  const deposits = (a.depositsUsd ?? 0) + (x.kind === "deposit" ? amount : 0);
  const withdrawals = (a.withdrawalsUsd ?? 0) + (x.kind === "withdrawal" ? amount : 0);
  await db.update(autotradeAccountsTable).set({ depositsUsd: Math.round(deposits * 100) / 100, withdrawalsUsd: Math.round(withdrawals * 100) / 100, pendingCashFlow: null } as any).where(eq(autotradeAccountsTable.id, acct.id));
  await db.insert(autotradeEventsTable).values({
    id,
    accountId: acct.id,
    kind: "cash_flow",
    message: `${label} logged by hand${landed ? "" : " (not in the cash yet: the session start moves when it shows up)"}${note ? `: ${note}` : ""}`,
    payload: { source: "manual", kind: x.kind, amount, signed, note, landed } satisfies FlowPayload,
  });
  if (landed) await rebaseForCashFlow(acct, signed);
  logger.info(`[autotrade] ${acct.label}: ${label} logged by hand (${landed ? "in the cash" : "awaiting"})`);
  return { status: landed ? "landed" : "awaiting", id };
}

/** Deposits and withdrawals for an account, newest first (found automatically or logged by hand). */
export async function cashFlowHistory(accountId: string, limit = 50): Promise<Array<{ id: string; at: string; kind: "deposit" | "withdrawal"; amount: number; source: "auto" | "manual"; note: string | null; status: string }>> {
  const rows = (await db
    .select({ id: autotradeEventsTable.id, at: autotradeEventsTable.createdAt, payload: autotradeEventsTable.payload, message: autotradeEventsTable.message })
    .from(autotradeEventsTable)
    .where(and(eq(autotradeEventsTable.accountId, accountId), eq(autotradeEventsTable.kind, "cash_flow")))
    .orderBy(desc(autotradeEventsTable.createdAt))
    .limit(limit)) as Array<{ id: string; at: Date; payload: FlowPayload | null; message: string }>;
  return rows
    .filter((r) => r.payload && (r.payload.kind === "deposit" || r.payload.kind === "withdrawal"))
    // A hand entry that confirmed an automatic one is shown once (the automatic one, marked confirmed).
    .filter((r) => !(r.payload!.source === "manual" && r.payload!.matched))
    .map((r) => ({
      id: r.id,
      at: new Date(r.at).toISOString(),
      kind: r.payload!.kind,
      amount: r.payload!.amount,
      source: r.payload!.source,
      note: r.payload!.note ?? null,
      status: r.payload!.source === "auto" ? (r.payload!.confirmedBy ? "found, confirmed" : "found in the cash") : r.payload!.landed === false ? "waiting for the cash" : r.payload!.loggedAmount !== undefined ? `logged as $${r.payload!.loggedAmount.toFixed(2)}, broker moved $${r.payload!.amount.toFixed(2)}` : "logged",
    }));
}

/**
 * A deposit or withdrawal logged by hand, with an "unmatched" cash line of the same sign booked
 * soon after it (the old code, or a log typed with the wrong amount): that line is the rest of the
 * same transfer, not a trading result. Folded into the entry and the totals, the line removed, and the
 * session start and risk peak moved by it. Only when no trade closed around it and the line is 15+
 * minutes old (the history scan has had its chance to explain it with real trades).
 */
export async function foldUnmatchedIntoFlows(acct: AutotradeAccount, now = new Date()): Promise<void> {
  const since = new Date(now.getTime() - 48 * 3_600_000);
  const flows = (await db
    .select({ id: autotradeEventsTable.id, payload: autotradeEventsTable.payload, at: autotradeEventsTable.createdAt })
    .from(autotradeEventsTable)
    .where(and(eq(autotradeEventsTable.accountId, acct.id), eq(autotradeEventsTable.kind, "cash_flow"), gte(autotradeEventsTable.createdAt, since)))) as Array<{ id: string; payload: FlowPayload | null; at: Date }>;
  const manual = flows.filter((f) => f.payload?.source === "manual" && f.payload.landed !== false && !f.payload.matched && !(f.payload as { corrected?: boolean }).corrected);
  if (!manual.length) return;
  const trades = (await db
    .select({ id: autotradeTradesTable.id, pnl: autotradeTradesTable.pnl, side: autotradeTradesTable.side, closedAt: autotradeTradesTable.closedAt, meta: autotradeTradesTable.meta, why: autotradeTradesTable.why })
    .from(autotradeTradesTable)
    .where(and(eq(autotradeTradesTable.accountId, acct.id), gte(autotradeTradesTable.closedAt, since)))) as Array<{ id: string; pnl: number | null; side: string; closedAt: Date; meta: Record<string, unknown> | null }>;
  for (const f of manual) {
    const p = f.payload!;
    const t0 = new Date(f.at).getTime();
    const line = trades.find((t) => {
      const at = new Date(t.closedAt).getTime();
      return t.side === "adjust" && t.meta?.unmatched === true && !t.meta?.folded && !t.meta?.fromCorrection && !/^Left over after the/.test(String((t as { why?: string }).why ?? "")) && Math.sign(t.pnl ?? 0) === Math.sign(p.signed) && at >= t0 - 5 * 60_000 && at <= t0 + 60 * 60_000 && now.getTime() - at >= 15 * 60_000;
    });
    if (!line) continue;
    const lt = new Date(line.closedAt).getTime();
    const tradedNear = trades.some((t) => t.side !== "adjust" && Math.abs(new Date(t.closedAt).getTime() - lt) <= 30 * 60_000 && new Date(t.closedAt).getTime() >= t0 - 30 * 60_000);
    if (tradedNear) continue;
    const extra = Math.round((line.pnl ?? 0) * 100) / 100;
    const signed = Math.round((p.signed + extra) * 100) / 100;
    await markManualFlow(f.id, { ...p, amount: Math.abs(signed), signed, loggedAmount: p.loggedAmount ?? p.amount });
    await db.delete(autotradeTradesTable).where(eq(autotradeTradesTable.id, line.id));
    const fresh = (await db.select().from(autotradeAccountsTable).where(eq(autotradeAccountsTable.id, acct.id)).limit(1)) as AutotradeAccount[];
    const a = (fresh[0] ?? acct) as AutotradeAccount & { depositsUsd?: number | null; withdrawalsUsd?: number | null; flowsAtBaselineUsd?: number | null; cashBaselineUsd?: number | null };
    // The unmatched line had already moved the detector's baseline past this cash drop, so the
    // baseline's flow mark moves with the totals: otherwise the detector sees the folded amount as
    // new money the other way (Dec 15: a phantom $108.02 "deposit").
    await db.update(autotradeAccountsTable).set({
      ...(p.signed < 0 ? { withdrawalsUsd: Math.round(((a.withdrawalsUsd ?? 0) - extra) * 100) / 100 } : { depositsUsd: Math.round(((a.depositsUsd ?? 0) + extra) * 100) / 100 }),
      ...(a.flowsAtBaselineUsd !== null && a.flowsAtBaselineUsd !== undefined ? { flowsAtBaselineUsd: Math.round((a.flowsAtBaselineUsd + extra) * 100) / 100 } : {}),
      pendingCashFlow: null,
    } as any).where(eq(autotradeAccountsTable.id, acct.id));
    // The line had counted as a trading result: take it back out of the session start and the peak.
    if (now.getTime() - lt < 6 * 3_600_000) await rebaseForCashFlow(acct, extra);
    await logEvent({ accountId: acct.id, kind: "settings", message: `${p.signed < 0 ? "Withdrawal" : "Deposit"} logged as $${(p.loggedAmount ?? p.amount).toFixed(2)} is $${Math.abs(signed).toFixed(2)}: the unmatched ${extra < 0 ? "−" : "+"}$${Math.abs(extra).toFixed(2)} line after it was the rest of the same transfer, not a trading result` });
    logger.info(`[autotrade] ${acct.label}: folded unmatched ${extra.toFixed(2)} into the hand-logged flow ${f.id}`);
  }
}

/**
 * Corrects the amount of a deposit or withdrawal logged by hand. The totals follow; when it had
 * already landed, the difference goes back into the cash as an "unmatched" line (the cash moved by
 * the old amount) and the session start and risk peak move by it, so the books still match the cash.
 */
export async function editCashFlow(acct: AutotradeAccount, flowId: string, amount: number): Promise<{ ok: true } | { ok: false; error: string }> {
  const [row] = (await db
    .select({ id: autotradeEventsTable.id, payload: autotradeEventsTable.payload, accountId: autotradeEventsTable.accountId })
    .from(autotradeEventsTable)
    .where(and(eq(autotradeEventsTable.id, flowId), eq(autotradeEventsTable.kind, "cash_flow")))
    .limit(1)) as Array<{ id: string; payload: FlowPayload | null; accountId: string }>;
  const p = row?.payload;
  if (!row || row.accountId !== acct.id || !p) return { ok: false, error: "Entry not found" };
  if (p.source !== "manual" || p.matched) return { ok: false, error: "Only entries logged by hand can be edited" };
  const amt = Math.round(amount * 100) / 100;
  const signed = p.kind === "deposit" ? amt : -amt;
  const diff = Math.round((signed - p.signed) * 100) / 100;
  if (diff === 0) return { ok: true };
  const a = acct as AutotradeAccount & { depositsUsd?: number | null; withdrawalsUsd?: number | null };
  await db.update(autotradeAccountsTable).set(
    (p.kind === "deposit" ? { depositsUsd: Math.round(((a.depositsUsd ?? 0) + diff) * 100) / 100 } : { withdrawalsUsd: Math.round(((a.withdrawalsUsd ?? 0) - diff) * 100) / 100 }) as any,
  ).where(eq(autotradeAccountsTable.id, acct.id));
  await markManualFlow(row.id, { ...p, amount: amt, signed, loggedAmount: p.loggedAmount ?? p.amount, corrected: true } as FlowPayload);
  if (p.landed !== false) {
    await insertUnmatched(acct, -diff, `Left over after the ${p.kind} was corrected from $${p.amount.toFixed(2)} to $${amt.toFixed(2)}.`, new Date(), { fromCorrection: true, folded: true });
    await rebaseForCashFlow(acct, diff);
  }
  await logEvent({ accountId: acct.id, kind: "settings", message: `${p.kind === "deposit" ? "Deposit" : "Withdrawal"} corrected from $${p.amount.toFixed(2)} to $${amt.toFixed(2)}` });
  return { ok: true };
}

/**
 * Net deposits (+) and withdrawals (−) that reached the cash since `since`: automatic ones, and hand-logged
 * ones once landed (at the time they landed). A hand entry that confirmed an automatic one isn't counted twice.
 */
export async function netFlowsSince(accountId: string, since: Date): Promise<number> {
  const rows = (await db
    .select({ payload: autotradeEventsTable.payload, at: autotradeEventsTable.createdAt })
    .from(autotradeEventsTable)
    .where(and(eq(autotradeEventsTable.accountId, accountId), eq(autotradeEventsTable.kind, "cash_flow"), gte(autotradeEventsTable.createdAt, new Date(since.getTime() - 2 * 86_400_000))))) as Array<{ payload: FlowPayload | null; at: Date }>;
  let sum = 0;
  for (const r of rows) {
    const p = r.payload;
    if (!p || (p.kind !== "deposit" && p.kind !== "withdrawal")) continue;
    if (p.source === "manual" && (p.matched || p.landed === false)) continue;
    const at = new Date(p.landedAt ?? r.at).getTime();
    if (at >= since.getTime()) sum += p.signed;
  }
  return Math.round(sum * 100) / 100;
}

/**
 * One-time repair (Dec 15, WICKBOT), run once at start and marked done:
 *  - removes the phantom "Deposit $108.02" the detector booked after the fold (fold didn't move the
 *    baseline), with the totals, the baseline mark, the risk peak and the goals it moved;
 *  - the hand entry logged as $50 (a test of the button) becomes the real internal transfer, $150.97;
 *    the other $7.05 of that cash drop was a hand trade closing, so it goes back as its own cash line.
 * Leaves deposits at the $194.11 actually deposited and withdrawals at $150.97.
 */
/** Dec 15 repair, second pass: the fold had pulled the −$7.05 correction line back in ($158.02 again). */
export async function repairDec15TransfersV2(): Promise<void> {
  const accounts = ((await db.select().from(autotradeAccountsTable)) as AutotradeAccount[]).filter((a) => a.label === "WICKBOT" && a.environment === "live");
  for (const acct of accounts) {
    const done = (await db.select({ id: autotradeEventsTable.id }).from(autotradeEventsTable).where(and(eq(autotradeEventsTable.accountId, acct.id), eq(autotradeEventsTable.kind, "repair"), eq(autotradeEventsTable.message, "dec15-transfers-2"))).limit(1)) as Array<{ id: string }>;
    if (done.length) continue;
    const day = (await db.select({ id: autotradeEventsTable.id, payload: autotradeEventsTable.payload }).from(autotradeEventsTable).where(and(eq(autotradeEventsTable.accountId, acct.id), eq(autotradeEventsTable.kind, "cash_flow"), gte(autotradeEventsTable.createdAt, new Date("2026-12-15T22:30:00Z"))))) as Array<{ id: string; payload: FlowPayload | null }>;
    const entry = day.find((r) => r.payload?.source === "manual" && r.payload.kind === "withdrawal" && r.payload.loggedAmount === 50);
    if (entry && Math.abs((entry.payload!.amount ?? 0) - 150.97) >= 0.01) {
      const fresh = ((await db.select().from(autotradeAccountsTable).where(eq(autotradeAccountsTable.id, acct.id)).limit(1)) as AutotradeAccount[])[0]!;
      await editCashFlow(fresh, entry.id, 150.97);
    }
    await db.insert(autotradeEventsTable).values({ id: randomUUID(), accountId: acct.id, kind: "repair", message: "dec15-transfers-2" } as any);
    logger.info(`[autotrade] ${acct.label}: Dec 15 transfers repaired (pass 2)`);
  }
}

export async function repairDec15Transfers(): Promise<void> {
  const accounts = ((await db.select().from(autotradeAccountsTable)) as AutotradeAccount[]).filter((a) => a.label === "WICKBOT" && a.environment === "live");
  for (const acct of accounts) {
    const done = (await db
      .select({ id: autotradeEventsTable.id })
      .from(autotradeEventsTable)
      .where(and(eq(autotradeEventsTable.accountId, acct.id), eq(autotradeEventsTable.kind, "repair"), eq(autotradeEventsTable.message, "dec15-transfers")))
      .limit(1)) as Array<{ id: string }>;
    if (done.length) continue;
    const day = (await db
      .select({ id: autotradeEventsTable.id, payload: autotradeEventsTable.payload, at: autotradeEventsTable.createdAt })
      .from(autotradeEventsTable)
      .where(and(eq(autotradeEventsTable.accountId, acct.id), eq(autotradeEventsTable.kind, "cash_flow"), gte(autotradeEventsTable.createdAt, new Date("2026-12-15T22:30:00Z"))))) as Array<{ id: string; payload: FlowPayload | null; at: Date }>;
    const phantoms = day.filter((r) => r.payload?.source === "auto" && r.payload.kind === "deposit" && Math.abs(r.payload.amount - 108.02) < 0.01);
    for (const ph of phantoms) {
      const fresh = ((await db.select().from(autotradeAccountsTable).where(eq(autotradeAccountsTable.id, acct.id)).limit(1)) as AutotradeAccount[])[0]!;
      const a = fresh as AutotradeAccount & { depositsUsd?: number | null; flowsAtBaselineUsd?: number | null };
      const rs = riskStateOf((fresh as { riskState?: unknown }).riskState);
      await db.delete(autotradeEventsTable).where(eq(autotradeEventsTable.id, ph.id));
      await db.update(autotradeAccountsTable).set({
        depositsUsd: Math.round(((a.depositsUsd ?? 0) - 108.02) * 100) / 100,
        ...(a.flowsAtBaselineUsd !== null && a.flowsAtBaselineUsd !== undefined ? { flowsAtBaselineUsd: Math.round((a.flowsAtBaselineUsd - 108.02) * 100) / 100 } : {}),
        ...(rs.peakCash ? { riskState: { ...rs, peakCash: Math.max(0, Math.round((rs.peakCash - 108.02) * 100) / 100) } } : {}),
        pendingCashFlow: null,
      } as any).where(eq(autotradeAccountsTable.id, acct.id));
      await db
        .update(autotradeGoalsTable)
        .set({ startEquity: sql`greatest(0, ${autotradeGoalsTable.startEquity} - 108.02)`, updatedAt: new Date() } as any)
        .where(and(eq(autotradeGoalsTable.accountId, acct.id), isNotNull(autotradeGoalsTable.startEquity), or(isNull(autotradeGoalsTable.endsAt), gt(autotradeGoalsTable.endsAt, new Date()))));
    }
    const entry = day.find((r) => r.payload?.source === "manual" && r.payload.kind === "withdrawal" && r.payload.loggedAmount === 50);
    if (entry && Math.abs((entry.payload!.amount ?? 0) - 150.97) >= 0.01) {
      const fresh = ((await db.select().from(autotradeAccountsTable).where(eq(autotradeAccountsTable.id, acct.id)).limit(1)) as AutotradeAccount[])[0]!;
      await editCashFlow(fresh, entry.id, 150.97);
      const [cur] = (await db.select({ payload: autotradeEventsTable.payload }).from(autotradeEventsTable).where(eq(autotradeEventsTable.id, entry.id)).limit(1)) as Array<{ payload: FlowPayload }>;
      if (cur) await markManualFlow(entry.id, { ...cur.payload, note: "Internal transfer WICKBOT → GenesisFX wallet ($150.97). The $50 entry was a test of the button." });
    }
    await db.insert(autotradeEventsTable).values({ id: randomUUID(), accountId: acct.id, kind: "repair", message: "dec15-transfers" } as any);
    await logEvent({ accountId: acct.id, kind: "settings", message: `Dec 15 transfers repaired: removed ${phantoms.length} phantom $108.02 deposit; the withdrawal is the $150.97 internal transfer; the other $7.05 is a cash line (a hand trade closing).` });
    logger.info(`[autotrade] ${acct.label}: Dec 15 transfers repaired`);
  }
}

/**
 * Removes a deposit or withdrawal logged by hand (a test, or a mistake): the totals, the risk peak and
 * the goals go back as if it was never logged; the session start is recomputed from the records.
 */
export async function deleteCashFlow(acct: AutotradeAccount, flowId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const [row] = (await db
    .select({ id: autotradeEventsTable.id, payload: autotradeEventsTable.payload, accountId: autotradeEventsTable.accountId })
    .from(autotradeEventsTable)
    .where(and(eq(autotradeEventsTable.id, flowId), eq(autotradeEventsTable.kind, "cash_flow")))
    .limit(1)) as Array<{ id: string; payload: FlowPayload | null; accountId: string }>;
  const p = row?.payload;
  if (!row || row.accountId !== acct.id || !p) return { ok: false, error: "Entry not found" };
  if (p.source !== "manual") return { ok: false, error: "Only entries logged by hand can be removed" };
  const a = acct as AutotradeAccount & { depositsUsd?: number | null; withdrawalsUsd?: number | null };
  // A hand entry that confirmed an automatic one never changed the totals (the automatic one did).
  if (!p.matched) {
    await db.update(autotradeAccountsTable).set(
      (p.kind === "deposit" ? { depositsUsd: Math.round(((a.depositsUsd ?? 0) - p.amount) * 100) / 100 } : { withdrawalsUsd: Math.round(((a.withdrawalsUsd ?? 0) - p.amount) * 100) / 100 }) as any,
    ).where(eq(autotradeAccountsTable.id, acct.id));
    if (p.landed !== false) await rebaseForCashFlow(acct, -p.signed);
  }
  await db.delete(autotradeEventsTable).where(eq(autotradeEventsTable.id, row.id));
  await logEvent({ accountId: acct.id, kind: "settings", message: `${p.kind === "deposit" ? "Deposit" : "Withdrawal"} of $${p.amount.toFixed(2)} logged by hand was removed` });
  return { ok: true };
}

/**
 * Dec 16 (owner): WICKBOT's trade credit is a fixed 319.76, left in Balance when the cash
 * ran out. It never changes and only backs margin; everything above it is cash. Sets the
 * credit once, so cash = balance − 319.76 everywhere, and starts the drawdown peak and
 * today's session from that cash (the owner measures from the starting cash). The cash-flow
 * tracker restarts there too, so the relabel isn't read as a withdrawal.
 */
export const WICKBOT_CREDIT_USD = 319.76;
export async function repairDec16Credit(): Promise<void> {
  const accounts = ((await db.select().from(autotradeAccountsTable)) as AutotradeAccount[]).filter((a) => a.label === "WICKBOT" && a.environment === "live");
  for (const acct of accounts) {
    const done = (await db.select({ id: autotradeEventsTable.id }).from(autotradeEventsTable).where(and(eq(autotradeEventsTable.accountId, acct.id), eq(autotradeEventsTable.kind, "repair"), eq(autotradeEventsTable.message, "dec16-credit"))).limit(1)) as Array<{ id: string }>;
    if (done.length) continue;
    if (acct.tradeCreditUsd === null || acct.tradeCreditUsd === undefined) {
      const balance = (acct.lastCashBalance ?? 0) + (acct.lastCredit ?? 0);
      const cash = Math.max(0, Math.round((balance - WICKBOT_CREDIT_USD) * 100) / 100);
      const a = acct as AutotradeAccount & { depositsUsd?: number | null; withdrawalsUsd?: number | null };
      const rs = riskStateOf((acct as { riskState?: unknown }).riskState);
      const now = new Date();
      await db
        .update(autotradeAccountsTable)
        .set({
          tradeCreditUsd: WICKBOT_CREDIT_USD,
          lastCredit: WICKBOT_CREDIT_USD,
          lastCashBalance: cash,
          lastEquity: cash,
          cashBaselineUsd: cash,
          cashBaselineAt: now,
          flowsAtBaselineUsd: (a.depositsUsd ?? 0) - (a.withdrawalsUsd ?? 0),
          pendingCashFlow: null,
          dayStartEquity: cash,
          riskState: { ...rs, peakCash: cash > 0 ? cash : rs.peakCash, peakAt: now.toISOString(), last: undefined, ...(rs.session ? { session: { ...rs.session, startEquity: cash, at: now.toISOString() } } : {}) },
          ...(acct.haltedReason && /^Auto risk: down/.test(acct.haltedReason) ? { haltedReason: null, haltedAt: null } : {}),
          updatedAt: now,
        } as any)
        .where(eq(autotradeAccountsTable.id, acct.id));
      await logEvent({ accountId: acct.id, kind: "settings", message: `Trade credit fixed at ${WICKBOT_CREDIT_USD.toFixed(2)} (margin only, never risked): cash ${cash.toFixed(2)} of the ${balance.toFixed(2)} balance. The drawdown peak and today's session start from that cash.` });
    }
    await db.insert(autotradeEventsTable).values({ id: randomUUID(), accountId: acct.id, kind: "repair", message: "dec16-credit" } as any);
    logger.info(`[autotrade] ${acct.label}: trade credit fixed at ${WICKBOT_CREDIT_USD}`);
  }
}

/**
 * Dec 16 fix to repairDec16Credit: it moved today's start but not the live session's own start
 * (riskState.session.startEquity), which every pass recomputes today's start from. The 319.76
 * relabelled as credit then read as a 68% session loss and halted WICKBOT. Moves the session
 * start down by the credit and lifts that halt. Once.
 */
export async function repairDec16CreditSession(): Promise<void> {
  const accounts = ((await db.select().from(autotradeAccountsTable)) as AutotradeAccount[]).filter((a) => a.label === "WICKBOT" && a.environment === "live");
  for (const acct of accounts) {
    const done = (await db.select({ id: autotradeEventsTable.id }).from(autotradeEventsTable).where(and(eq(autotradeEventsTable.accountId, acct.id), eq(autotradeEventsTable.kind, "repair"), eq(autotradeEventsTable.message, "dec16-credit-session"))).limit(1)) as Array<{ id: string }>;
    if (done.length) continue;
    const rs = riskStateOf((acct as { riskState?: unknown }).riskState);
    const cash = acct.lastCashBalance ?? acct.lastEquity ?? 0;
    if (rs.session && rs.session.startEquity > cash + WICKBOT_CREDIT_USD * 0.5) {
      const startEquity = Math.max(0, Math.round((rs.session.startEquity - WICKBOT_CREDIT_USD) * 100) / 100);
      await db
        .update(autotradeAccountsTable)
        .set({
          riskState: { ...rs, session: { ...rs.session, startEquity }, last: undefined },
          dayStartEquity: startEquity,
          ...(acct.haltedReason && /^Session loss limit hit/.test(acct.haltedReason) ? { haltedReason: null, haltedAt: null } : {}),
          updatedAt: new Date(),
        } as any)
        .where(eq(autotradeAccountsTable.id, acct.id));
      await logEvent({ accountId: acct.id, kind: "resume", message: `Session start corrected to ${startEquity.toFixed(2)} cash (the 319.76 trade credit was still in it): the session-loss halt was false and is lifted` });
    }
    await db.insert(autotradeEventsTable).values({ id: randomUUID(), accountId: acct.id, kind: "repair", message: "dec16-credit-session" } as any);
  }
}
