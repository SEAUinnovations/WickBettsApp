// Pure math for deposits / withdrawals (cashFlows.test.ts). No database here.

export interface FlowState {
  baselineUsd: number | null;
  /** deposits − withdrawals at the baseline; null = the baseline cash (first read). */
  flowsAtBaselineUsd?: number | null;
  depositsUsd: number | null;
  withdrawalsUsd: number | null;
  pending: { amount: number; at: number } | null;
}

export type FlowPayload = { source: "auto" | "manual"; kind: "deposit" | "withdrawal"; amount: number; signed: number; note?: string | null; landed?: boolean; matched?: string; loggedAmount?: number; confirmedBy?: string; landedAt?: string };

/** Cash the trades and the recorded flows don't explain (null before the first read). Pure. */
export function unexplainedCash(state: FlowState, cash: number, realizedSinceBaseline: number): number | null {
  if (state.depositsUsd === null || state.baselineUsd === null) return null;
  const recorded = state.depositsUsd - (state.withdrawalsUsd ?? 0) - (state.flowsAtBaselineUsd ?? state.baselineUsd);
  return cash - state.baselineUsd - realizedSinceBaseline - recorded;
}

/** Smallest unexplained change treated as money moving: max($5, 1% of cash). */
export const flowThreshold = (cash: number) => Math.max(5, Math.abs(cash) * 0.01);

/**
 * A flow logged by hand, against the cash the account showed: already in the cash
 * ("landed", it explains the gap) or not yet ("awaiting", the cash will catch up).
 * Pure; cashFlows.test.ts.
 */
export function manualFlowLanded(unexplainedBefore: number | null, signed: number, cash: number): boolean {
  if (unexplainedBefore === null) return true; // no reads yet: the first read starts from this cash
  return Math.abs(unexplainedBefore - signed) < flowThreshold(cash);
}

/**
 * While hand-logged flows wait for the cash (`unexplained` already counts them):
 *  wait   – not in the cash yet, or only part of it;
 *  landed – in the cash. `extra` is how much more the broker moved the same way than was
 *           logged (e.g. $50 logged, $150.97 transferred out): the broker's figure stands;
 *  null   – the cash moved the other way: the detector handles it.
 * Pure; cashFlows.test.ts.
 */
export function awaitingLanding(unexplained: number | null, waitingSigned: number, cash: number): { kind: "wait" } | { kind: "landed"; extra: number } | null {
  if (unexplained === null || waitingSigned === 0) return null;
  const thr = flowThreshold(cash);
  if (Math.abs(unexplained) < thr) return { kind: "landed", extra: 0 };
  const sameWay = Math.sign(unexplained) === Math.sign(waitingSigned);
  // More left (or came in) than was logged: the whole move is the transfer.
  if (sameWay) return { kind: "landed", extra: Math.round(unexplained * 100) / 100 };
  // Nothing or only part of it has shown up yet.
  if (Math.abs(unexplained) <= Math.abs(waitingSigned) + thr) return { kind: "wait" };
  return null;
}

/** awaitingLanding as a plain label. Pure. */
export function awaitingStep(unexplained: number | null, waitingSigned: number, cash: number): "wait" | "landed" | null {
  return awaitingLanding(unexplained, waitingSigned, cash)?.kind ?? null;
}

/** Same flow already found automatically (last 3 days, same kind, within $1 or 1%, not yet confirmed). Pure. */
export function matchesAuto(p: FlowPayload | null, kind: "deposit" | "withdrawal", amount: number): boolean {
  return !!p && p.source === "auto" && p.kind === kind && !p.confirmedBy && Math.abs(p.amount - amount) <= Math.max(1, amount * 0.01);
}


/** Looser: an unconfirmed automatic flow of the same kind from the last 24h, at least the amount typed. Pure. */
export function matchesAutoLoose(p: FlowPayload | null, kind: "deposit" | "withdrawal", amount: number, at: Date | undefined, now: Date): boolean {
  return !!p && p.source === "auto" && p.kind === kind && !p.confirmedBy && p.amount >= amount && !!at && now.getTime() - new Date(at).getTime() <= 86_400_000;
}

/** With trades closed since the last check: a cash move at least $50 and 5× their gross P&L is money moved, not trading. Pure. */
export function clearlyMoneyMoved(amount: number, grossClosedPnl: number): boolean {
  return Math.abs(amount) >= Math.max(50, 5 * grossClosedPnl);
}
