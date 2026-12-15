// Pure math for deposits / withdrawals (cashFlows.test.ts). No database here.

export interface FlowState {
  baselineUsd: number | null;
  /** deposits − withdrawals at the baseline; null = the baseline cash (first read). */
  flowsAtBaselineUsd?: number | null;
  depositsUsd: number | null;
  withdrawalsUsd: number | null;
  pending: { amount: number; at: number } | null;
}

export type FlowPayload = { source: "auto" | "manual"; kind: "deposit" | "withdrawal"; amount: number; signed: number; note?: string | null; landed?: boolean; matched?: string; confirmedBy?: string; landedAt?: string };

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

/** While hand-logged flows wait for the cash: "wait" (still missing), "landed" (now in), or null (something else moved). Pure. */
export function awaitingStep(unexplained: number | null, waitingSigned: number, cash: number): "wait" | "landed" | null {
  if (unexplained === null || waitingSigned === 0) return null;
  const thr = flowThreshold(cash);
  if (Math.abs(unexplained + waitingSigned) < thr) return "wait";
  if (Math.abs(unexplained) < thr) return "landed";
  return null;
}

/** Same flow already found automatically (last 3 days, same kind, within $1 or 1%, not yet confirmed). Pure. */
export function matchesAuto(p: FlowPayload | null, kind: "deposit" | "withdrawal", amount: number): boolean {
  return !!p && p.source === "auto" && p.kind === kind && !p.confirmedBy && Math.abs(p.amount - amount) <= Math.max(1, amount * 0.01);
}

