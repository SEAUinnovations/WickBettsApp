// Runs the strategy pipeline (pipeline.ts) against each connected account:
// keeps one managed strategy row per playbook × symbol, re-grades every lane
// on fresh broker history every few hours, and switches on only the best
// qualified lane per symbol at the risk its stage allows. The normal runner
// then trades the enabled rows exactly as before.

import { sessionTag, smaSeriesFrom, smaTag, volumeTags } from "./confluence.js";
import { candleTag } from "./candles.js";
import { RISK_PROFILES, profileOf } from "./riskProfile.js";
import type { Tagger } from "./pipeline.js";
import type { Bar } from "./strategy.js";
import { and, eq, sql } from "drizzle-orm";
import { db, autotradeAccountsTable, autotradeEventsTable, autotradeStrategiesTable, autotradeTradesTable, type AutotradeAccount, type AutotradeStrategy } from "../../lib/db.js";
import { logger } from "../../lib/logger.js";
import { ALLOWED_SYMBOLS, SYMBOL_SPECS, type CanonSymbol } from "./symbols.js";
import { effectiveRiskPct } from "./execution.js";
import { clientFor, logEvent } from "./runner.js";
import {
  GRADING,
  applyRealResults,
  realStats,
  simulateMtfLane,
  PLAYBOOKS,
  TF_MS,
  gradeLane,
  pickPerSymbol,
  playbookByKey,
  riskScaleFor,
  simulateLane,
  stageFor,
  isSettled,
  promoteSettled,
  type LaneStats,
  type Stage,
} from "./pipeline.js";

const REGRADE_MS = 6 * 3_600_000;
export const HISTORY_DAYS: Record<"5m" | "15m" | "1H", number> = { "5m": 90, "15m": 90, "1H": 240 };

const lastGraded = new Map<string, number>();
const running = new Set<string>();
export const pipelineStatus: Record<string, { at: number; lanes: number; trading: number; error: string | null; running: boolean }> = {};

export function laneId(accountId: string, playbook: string, symbol: string): string {
  return `lane-${accountId}-${playbook}-${symbol}`;
}

/** Makes sure every playbook × symbol lane exists for this account. */
export async function seedLanes(acct: AutotradeAccount): Promise<number> {
  const existing = new Set(
    (await db.select({ id: autotradeStrategiesTable.id }).from(autotradeStrategiesTable).where(eq(autotradeStrategiesTable.accountId, acct.id))).map(
      (r: { id: string }) => r.id,
    ),
  );
  let added = 0;
  for (const pb of PLAYBOOKS) {
    for (const sym of ALLOWED_SYMBOLS) {
      const id = laneId(acct.id, pb.key, sym);
      if (existing.has(id)) continue;
      await db
        .insert(autotradeStrategiesTable)
        .values({
          id,
          accountId: acct.id,
          symbol: sym,
          enabled: false,
          type: pb.type,
          timeframe: pb.timeframe,
          ...(pb.ema ?? {}),
          rewardRiskRatio: pb.rewardRiskRatio,
          contractSize: SYMBOL_SPECS[sym].defaultContractSize,
          params: pb.thesisTf ? { thesisTf: pb.thesisTf, entry: pb.entry ?? "bos", ...(pb.orbMinutes ? { orbMinutes: pb.orbMinutes } : {}) } : pb.orbMinutes ? { orbMinutes: pb.orbMinutes } : {},
          useMarketContext: true,
          managed: true,
          playbook: pb.key,
          stage: "learning",
          stageReason: "Waiting for first grading",
        } as any)
        .onConflictDoNothing();
      added++;
    }
  }
  return added;
}

/**
 * Grades every lane of one account on broker history and applies the result.
 * About 2 history requests per symbol plus one quote, spread through the
 * shared TradeLocker queue.
 */
export async function gradeAccount(acct: AutotradeAccount): Promise<void> {
  if (running.has(acct.id)) return;
  running.add(acct.id);
  pipelineStatus[acct.id] = { ...(pipelineStatus[acct.id] ?? { at: 0, lanes: 0, trading: 0, error: null }), running: true };
  const now = Date.now();
  try {
    await seedLanes(acct);
    const client = clientFor(acct);
    const lanes = (await db
      .select()
      .from(autotradeStrategiesTable)
      .where(and(eq(autotradeStrategiesTable.accountId, acct.id), eq(autotradeStrategiesTable.managed, true)))) as AutotradeStrategy[];

    const realOrders = new Map<string, number>(
      (
        await db
          .select({ id: autotradeEventsTable.strategyId, n: sql<number>`count(*)::int` })
          .from(autotradeEventsTable)
          .where(and(eq(autotradeEventsTable.accountId, acct.id), eq(autotradeEventsTable.kind, "order_placed")))
          .groupBy(autotradeEventsTable.strategyId)
      ).map((r: { id: string | null; n: number }) => [r.id ?? "", r.n]),
    );

    // Closed real trades per lane (from the journal), to check the backtest against reality.
    const closedReal = await db
      .select({ strategyId: autotradeTradesTable.strategyId, pnl: autotradeTradesTable.pnl, side: autotradeTradesTable.side, entry: autotradeTradesTable.entryPrice, exit: autotradeTradesTable.exitPrice, risk: autotradeTradesTable.risk })
      .from(autotradeTradesTable)
      .where(eq(autotradeTradesTable.accountId, acct.id));
    const realFor = (laneId: string) => {
      const rows = closedReal
        .filter((t: { strategyId: string | null }) => t.strategyId === laneId)
        .map((t: { pnl: number | null; side: string; entry: number; exit: number | null; risk: number | null }) => ({
          pnl: t.pnl,
          r: t.risk && t.exit !== null ? ((t.side === "sell" ? -1 : 1) * (t.exit - t.entry)) / t.risk : null,
        }));
      return realStats(rows, realOrders.get(laneId) ?? 0);
    };

    // Lanes whose playbook was retired (e.g. the old 30-minute ORB) are switched off.
    for (const l of lanes.filter((x) => !playbookByKey(x.playbook ?? ""))) {
      if (l.enabled || l.stage !== "retired") {
        await db
          .update(autotradeStrategiesTable)
          .set({ enabled: false, stage: "retired", stageReason: "Retired playbook", updatedAt: new Date() })
          .where(eq(autotradeStrategiesTable.id, l.id));
      }
    }

    const graded: Array<{ lane: AutotradeStrategy; stats: LaneStats | null; stage: Stage; why: string; settled?: boolean; historyDays?: number }> = [];
    // Retired lanes are done: never graded or backtested again.
    const live = lanes.filter((l) => l.stage !== "retired" && playbookByKey(l.playbook ?? ""));
    // Settled lanes keep their stored backtest; only real trades move them.
    const storedOf = (l: AutotradeStrategy) => (l.stats as (LaneStats & { settled?: boolean; historyDays?: number }) | null) ?? null;
    // Settled lanes without a confluence study get one more backtest to measure it.
    const settledLane = (l: AutotradeStrategy) => storedOf(l)?.settled === true && !!storedOf(l)?.confluence;
    for (const lane of live.filter(settledLane)) {
      const stats = storedOf(lane)!;
      const { stage, why } = promoteSettled(applyRealResults(stageFor(stats), realFor(lane.id)), stats, true, realFor(lane.id));
      graded.push({ lane, stats, stage, why: `${why} (settled: backtest done)`, settled: true, historyDays: stats.historyDays });
    }
    for (const sym of ALLOWED_SYMBOLS as readonly CanonSymbol[]) {
      const symLanes = live.filter((l) => l.symbol === sym && !settledLane(l));
      if (!symLanes.length) continue;
      const ins = await client.findCanonical(acct.brokerAccountId, acct.brokerAccNum, sym).catch(() => null);
      if (!ins) {
        for (const lane of symLanes) graded.push({ lane, stats: null, stage: "benched", why: "Not offered by this broker account" });
        continue;
      }
      let spread = 0;
      try {
        const q = await client.getQuote(acct.brokerAccNum, ins);
        spread = Math.max(0, q.ask - q.bid);
      } catch {
        /* no quote: grade without spread */
      }
      for (const tf of ["5m", "15m", "1H"] as const) {
        const tfLanes = symLanes.filter((l) => playbookByKey(l.playbook ?? "")?.timeframe === tf);
        if (!tfLanes.length) continue;
        let bars;
        try {
          bars = await client.getBarsRange(acct.brokerAccNum, ins, tf, TF_MS[tf], now - HISTORY_DAYS[tf] * 86_400_000, now);
          bars = bars.filter((b) => b.t + TF_MS[tf] <= now);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          for (const lane of tfLanes) graded.push({ lane, stats: null, stage: (lane.stage as Stage) ?? "learning", why: `History unavailable: ${msg}` });
          if (/rate/i.test(msg)) throw err;
          continue;
        }
        for (const lane of tfLanes) {
          const pb = playbookByKey(lane.playbook ?? "")!;
          const tag = laneTagger(bars, TF_MS[tf]);
          const trades = pb.type === "mtf_pattern" ? await simulateMtfLane(bars, pb, { spread, symbol: sym, tag }) : await simulateLane(bars, pb, { spread, symbol: sym, tag });
          const stats = gradeLane(trades, now);
          const graded0 = applyRealResults(stageFor(stats), realFor(lane.id));
          const settled = graded0.stage !== "benched" && isSettled(stats, HISTORY_DAYS[tf]);
          const { stage, why } = promoteSettled(graded0, stats, settled, realFor(lane.id));
          graded.push({ lane, stats, stage, why: settled ? `${why} (settled: ${HISTORY_DAYS[tf]}d backtest ≥ 40% wins, no more backtests)` : why, settled, historyDays: HISTORY_DAYS[tf] });
        }
      }
    }

    // Benched on evidence (backtest or real trades) → retired for good.
    for (const g of graded) {
      if (g.stage === "benched" && g.stats) {
        g.stage = "retired";
        g.why = `Retired: ${g.why}`;
      }
    }

    // Best qualified lane per symbol trades; everything else is switched off.
    const env = acct.environment === "live" ? "live" : "demo";
    const prof = RISK_PROFILES[profileOf((acct as { riskProfile?: string }).riskProfile)];
    // Every qualifying lane is switched on; the risk rules still allow only
    // one open position per symbol, so the first setup to fire takes it.
    const pickedIds = new Set(graded.filter((g) => riskScaleFor(g.stage, env as "demo" | "live", prof.probation) > 0).map((g) => g.lane.id));
    const baseRisk = effectiveRiskPct(acct, null, acct.lastEquity);
    let trading = 0;
    const changes: string[] = [];
    for (const g of graded) {
      const on = pickedIds.has(g.lane.id);
      const scale = riskScaleFor(g.stage, env, prof.probation);
      if (on) trading++;
      const why = on ? g.why : riskScaleFor(g.stage, env, prof.probation) > 0 ? `${g.why}; another playbook on ${g.lane.symbol} scores higher` : env === "live" && g.stage === "probation" ? `${g.why}; live trades active lanes only` : g.why;
      await db
        .update(autotradeStrategiesTable)
        .set({
          stage: g.stage,
          stageReason: why,
          stats: g.stats
            ? ({ ...g.stats, realOrders: realOrders.get(g.lane.id) ?? 0, version: GRADING.version, settled: g.settled === true, historyDays: g.historyDays ?? null } as any)
            : g.lane.stats,
          gradedAt: new Date(),
          enabled: on,
          riskPerTradePct: on && scale < 1 ? Number((baseRisk * scale).toFixed(3)) : null,
          updatedAt: new Date(),
        })
        .where(eq(autotradeStrategiesTable.id, g.lane.id));
      if (g.lane.stage !== g.stage || g.lane.enabled !== on) {
        const pb = playbookByKey(g.lane.playbook ?? "");
        changes.push(`${g.lane.symbol} ${pb?.name ?? g.lane.playbook} ${pb?.timeframe ?? ""}: ${g.lane.stage} → ${g.stage}${on ? " (trading)" : ""}`);
      }
    }
    lastGraded.set(acct.id, Date.now());
    pipelineStatus[acct.id] = { at: Date.now(), lanes: graded.length, trading, error: null, running: false };
    await logEvent({
      accountId: acct.id,
      kind: "pipeline",
      message: `Graded ${graded.length} strategy lanes: ${trading} trading${changes.length ? `. Changes: ${changes.slice(0, 12).join("; ")}${changes.length > 12 ? ` (+${changes.length - 12} more)` : ""}` : ", no changes"}`,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    pipelineStatus[acct.id] = { ...(pipelineStatus[acct.id] ?? { at: 0, lanes: 0, trading: 0 }), error: msg, running: false };
    // Try again in 30 minutes rather than 6 hours.
    lastGraded.set(acct.id, Date.now() - REGRADE_MS + 30 * 60_000);
    logger.warn(`[autotrade] pipeline grading failed for ${acct.label}: ${msg}`);
  } finally {
    running.delete(acct.id);
  }
}

/** Tags each backtest entry with what every confluence said, using only bars closed by then. */
function laneTagger(bars: Bar[], tfMs: number): Tagger {
  const series = smaSeriesFrom(bars, tfMs);
  return (window, idea) => {
    const at = idea.barTime + tfMs;
    return { ...volumeTags(window, idea.side), sma: smaTag(series, at, idea.side), session: sessionTag(at), candles: candleTag(window, idea.side) };
  };
}

/** Called from the runner every minute: grades at most one due account per call. */
export async function maybeRunPipeline(accounts: AutotradeAccount[]): Promise<void> {
  if (running.size) return;
  for (const acct of accounts) {
    if (!lastGraded.has(acct.id)) {
      const rows = await db
        .select({ gradedAt: autotradeStrategiesTable.gradedAt, stats: autotradeStrategiesTable.stats, playbook: autotradeStrategiesTable.playbook, stage: autotradeStrategiesTable.stage })
        .from(autotradeStrategiesTable)
        .where(and(eq(autotradeStrategiesTable.accountId, acct.id), eq(autotradeStrategiesTable.managed, true)));
      const last = Math.max(0, ...rows.map((r: { gradedAt: Date | null }) => (r.gradedAt ? new Date(r.gradedAt).getTime() : 0)));
      // New playbooks or new grading rules since the last run: grade now.
      const stale =
        PLAYBOOKS.some((p) => !rows.some((r: { playbook: string | null }) => r.playbook === p.key)) ||
        rows.some((r: { stats: unknown; stage: string | null }) => r.stage !== "retired" && (r.stats as { version?: number } | null)?.version !== GRADING.version && r.stats !== null);
      lastGraded.set(acct.id, stale ? 0 : last);
    }
    if (Date.now() - (lastGraded.get(acct.id) ?? 0) >= REGRADE_MS) {
      // Fire and forget: grading takes a while and the tick shouldn't wait.
      void gradeAccount(acct);
      return;
    }
  }
}

/** Re-grade an account now (admin button / right after connecting). */
export function regradeSoon(acct: AutotradeAccount): void {
  lastGraded.set(acct.id, 0);
  void gradeAccount(acct);
}

export async function accountById(id: string): Promise<AutotradeAccount | null> {
  const [a] = await db.select().from(autotradeAccountsTable).where(eq(autotradeAccountsTable.id, id)).limit(1);
  return (a as AutotradeAccount) ?? null;
}
