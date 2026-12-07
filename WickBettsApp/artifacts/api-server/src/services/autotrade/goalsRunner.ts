// Weekly goal bookkeeping for the runner: keeps each account's goal row for
// the current week, re-assesses pace every few minutes, raises a permission
// request when behind, and hands the runner the risk multiplier to apply.
// The logic itself is in goals.ts.

import { randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { db, autotradeGoalsTable, autotradeStrategiesTable, type AutotradeAccount, type AutotradeGoal } from "../../lib/db.js";
import { effectiveRiskPct } from "./execution.js";
import { GOAL_RULES, assessGoal, expectedUsdPerDay, shouldRequest, weekStartNY, type GoalAssessment } from "./goals.js";
import { HISTORY_DAYS } from "./pipelineRunner.js";
import type { LaneStats } from "./pipeline.js";

const ASSESS_EVERY_MS = 5 * 60_000;
const lastAssessed = new Map<string, number>();
/** accountId → multiplier for this week (1 when there's no goal). */
const multipliers = new Map<string, number>();

export function goalMultiplier(accountId: string): number {
  return multipliers.get(accountId) ?? 1;
}

export function effectiveMultiplier(g: Pick<AutotradeGoal, "riskMultiplier" | "metAt">): number {
  return g.metAt ? Math.min(g.riskMultiplier, GOAL_RULES.protectMultiplier) : g.riskMultiplier;
}

/** This week's goal, rolling last week's target forward (risk reset to 1x). */
export async function currentGoal(accountId: string, now = new Date()): Promise<AutotradeGoal | null> {
  const week = weekStartNY(now);
  const [g] = await db
    .select()
    .from(autotradeGoalsTable)
    .where(eq(autotradeGoalsTable.accountId, accountId))
    .orderBy(desc(autotradeGoalsTable.weekStart))
    .limit(1);
  if (!g) return null;
  if (g.weekStart === week) return g;
  if (g.weekStart > week) return null;
  const row = { id: randomUUID(), accountId, weekStart: week, targetUsd: g.targetUsd, riskMultiplier: 1 };
  await db.insert(autotradeGoalsTable).values(row).onConflictDoNothing();
  const [fresh] = await db
    .select()
    .from(autotradeGoalsTable)
    .where(and(eq(autotradeGoalsTable.accountId, accountId), eq(autotradeGoalsTable.weekStart, week)));
  return fresh ?? null;
}

type Log = (e: { accountId: string; kind: string; message: string }) => Promise<void>;

export async function updateGoal(acct: AutotradeAccount, equity: number, maxDailyLossPct: number, now: Date, log: Log): Promise<GoalAssessment | null> {
  const last = lastAssessed.get(acct.id) ?? 0;
  if (now.getTime() - last < ASSESS_EVERY_MS) return null;
  lastAssessed.set(acct.id, now.getTime());

  let g = await currentGoal(acct.id, now);
  if (!g) {
    multipliers.delete(acct.id);
    return null;
  }
  if (g.startEquity === null) {
    await db.update(autotradeGoalsTable).set({ startEquity: equity, updatedAt: now }).where(eq(autotradeGoalsTable.id, g.id));
    g = { ...g, startEquity: equity };
  }

  const lanes = await db
    .select()
    .from(autotradeStrategiesTable)
    .where(and(eq(autotradeStrategiesTable.accountId, acct.id), eq(autotradeStrategiesTable.managed, true), eq(autotradeStrategiesTable.enabled, true)));
  const mult = effectiveMultiplier(g);
  const edge = expectedUsdPerDay(
    lanes.map((l: any) => ({
      stats: (l.stats as LaneStats | null) ?? null,
      days: HISTORY_DAYS[l.timeframe as keyof typeof HISTORY_DAYS] ?? 90,
      riskPct: effectiveRiskPct(acct, l, equity) * mult,
    })),
    equity,
  );
  const baseRiskPct = effectiveRiskPct(acct, null, equity);
  const a = assessGoal({ now, targetUsd: g.targetUsd, startEquity: g.startEquity!, equity, expectedUsdPerDay: edge, currentMultiplier: mult, baseRiskPct, maxDailyLossPct });

  const patch: Partial<AutotradeGoal> = { assessment: a as unknown as AutotradeGoal["assessment"], updatedAt: now };
  if (a.status === "met" && !g.metAt) {
    patch.metAt = now;
    if (g.requestStatus === "pending") patch.requestStatus = null;
    await log({ accountId: acct.id, kind: "goal_met", message: a.note });
  }
  const prevMult = (g.request as { multiplier?: number } | null)?.multiplier ?? null;
  if (!g.metAt && shouldRequest(a, mult, { status: g.requestStatus, requestedAt: g.requestedAt, decidedAt: g.decidedAt, multiplier: prevMult }, now)) {
    const m = a.recommendedMultiplier!;
    patch.requestStatus = "pending";
    patch.requestedAt = now;
    patch.request = { multiplier: m, riskPct: Number((baseRiskPct * m).toFixed(2)), baseRiskPct, note: a.note } as AutotradeGoal["request"];
    await log({
      accountId: acct.id,
      kind: "goal_request",
      message: `Permission needed: ${a.note} Approve ${m}x risk (${(baseRiskPct * m).toFixed(2)}% per trade instead of ${baseRiskPct.toFixed(2)}%) in Bot World, or deny to keep normal risk. Daily loss limit and position limits stay as they are.`,
    });
  }
  await db.update(autotradeGoalsTable).set(patch).where(eq(autotradeGoalsTable.id, g.id));
  multipliers.set(acct.id, effectiveMultiplier({ riskMultiplier: g.riskMultiplier, metAt: patch.metAt ?? g.metAt }));
  return a;
}

/** Called by the API after a decision so the next order uses it right away. */
export function refreshMultiplier(accountId: string, g: AutotradeGoal | null): void {
  if (!g) multipliers.delete(accountId);
  else multipliers.set(accountId, effectiveMultiplier(g));
  lastAssessed.delete(accountId);
}
