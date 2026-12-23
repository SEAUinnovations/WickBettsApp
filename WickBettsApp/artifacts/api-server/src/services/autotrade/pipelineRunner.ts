// Runs the strategy pipeline (pipeline.ts) against each connected account:
// keeps one managed strategy row per playbook × symbol, re-grades every lane
// on fresh broker history every few hours, and switches on only the best
// qualified lane per symbol at the risk its stage allows. The normal runner
// then trades the enabled rows exactly as before.

import { gradeDue } from "./sessions.js";
import { SCALP } from "./scalp.js";
import { normalSpread } from "./spreadWatch.js";
import { manualEvidenceFor, manualStudy } from "./manualEvidence.js";
import { sessionTag, smaSeriesFrom, smaTag, volumeTags } from "./confluence.js";
import { pickLaneSource, riskFieldsFrom, type RiskFields } from "./laneSource.js";
import { candleTag } from "./candles.js";
import { gapTag } from "./gap.js";
import { registerProfileBars, withProfileSymbol } from "./rangeProfile.js";
import { LATE_TRAIL } from "./trailing.js";
import { smallActive, smallLaneQualifies, type SmallLaneStats } from "./smallAccount.js";
import { sprintLaneQualifies, sprintOn } from "./sprint.js";
import { riskStateOf } from "./autoRisk.js";
import { RISK_PROFILES, profileOf, pickGatedLanes, starterQualifies, type GateRecord, type GateStats } from "./riskProfile.js";
import type { RealStats, Tagger } from "./pipeline.js";
import { REAL_RULES, liveGate, type LiveApproval } from "./pipeline.js";
import type { Bar } from "./strategy.js";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { db, autotradeAccountsTable, autotradeEventsTable, autotradeStrategiesTable, autotradeTradesTable, type AutotradeAccount, type AutotradeStrategy } from "../../lib/db.js";
import { logger } from "../../lib/logger.js";
import { ALLOWED_SYMBOLS, DEMO_PROOF_PLAYBOOKS, DEMO_PROOF_SYMBOLS, SYMBOL_SPECS, type CanonSymbol } from "./symbols.js";
import { randomUUID } from "node:crypto";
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
  demoProof,
  DEMO_PROOF,
  liveRecord,
  type LiveBench,
  trailStudy,
  type SimTrade,
  type LaneStats,
  type Stage,
} from "./pipeline.js";
import { edgeTags } from "./setupScore.js";

/** After a failed grading: not before this time. */
const retryAfter = new Map<string, number>();
export const HISTORY_DAYS: Record<"5m" | "15m" | "1H", number> = { "5m": 90, "15m": 90, "1H": 240 };

const lastGraded = new Map<string, number>();
/** Lanes changed by an account's last grading or sync. */
export const lastChanges = new Map<string, number>();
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
      if (pb.symbols && !pb.symbols.includes(sym)) continue;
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
      .select({ strategyId: autotradeTradesTable.strategyId, pnl: autotradeTradesTable.pnl, side: autotradeTradesTable.side, entry: autotradeTradesTable.entryPrice, exit: autotradeTradesTable.exitPrice, risk: autotradeTradesTable.risk, closedAt: autotradeTradesTable.closedAt })
      .from(autotradeTradesTable)
      .where(eq(autotradeTradesTable.accountId, acct.id))
      // Oldest first: the learning rules read recent results from the tail.
      .orderBy(autotradeTradesTable.closedAt);
    type RealRow = { strategyId: string | null; pnl: number | null; side: string; entry: number; exit: number | null; risk: number | null; closedAt: Date | string | null };
    const toR = (t: RealRow) => ({ pnl: t.pnl, r: t.risk && t.exit !== null ? ((t.side === "sell" ? -1 : 1) * (t.exit - t.entry)) / t.risk : null });
    // This account's own real trades on a lane.
    const realFor = (laneId: string) => realStats((closedReal as RealRow[]).filter((t) => t.strategyId === laneId && t.side !== "adjust").map(toR), realOrders.get(laneId) ?? 0);
    // Collective data: real trades on the same playbook and symbol across every GenesisFX bot account (demo and live).
    const { all: pool, demoSince } = await pooledResults(acct);
    const pooledFor = (lane: AutotradeStrategy) => pool.get(`${lane.playbook}|${lane.symbol}`) ?? null;
    // LIVE trades a lane only after the demo has proven it with real trades: consistent
    // (payoff-adjusted consistency ratio) and profitable, over DEMO_PROOF.minTrades trades or more.
    // Every lane, not just the FX majors; demo and backtests do all the testing.
    // Demo trains, live trades what passed (liveGate in pipeline.ts). The first live grading after
    // this rule keeps the lanes live already traded under the old rule (one time, per account).
    const grandfather =
      acct.environment === "live" &&
      !(
        (await db
          .select({ id: autotradeEventsTable.id })
          .from(autotradeEventsTable)
          .where(and(eq(autotradeEventsTable.accountId, acct.id), eq(autotradeEventsTable.kind, "repair"), eq(autotradeEventsTable.message, "live-approvals-grandfathered")))
          .limit(1)) as unknown[]
      ).length;
    const PRE_RULE_PLAYBOOKS = new Set(["pattern_15m", "pattern_30m", "pattern_1h", "pattern_4h", "orb_15m", "orb_1h", "pattern_1h_orb", "candles_5m", "candles_15m", "candles_1h", "smc_15m", "smc_1h", "ema_15m", "ema_1h"]);
    const oldRuleTraded = (lane: AutotradeStrategy) =>
      PRE_RULE_PLAYBOOKS.has(lane.playbook ?? "") && !(DEMO_PROOF_SYMBOLS as readonly string[]).includes(lane.symbol) && !DEMO_PROOF_PLAYBOOKS.includes(lane.playbook ?? "");
    const approvals = new Map<string, LiveApproval>();
    const studied: SimTrade[] = [];
    // LIVE only: lanes sent back to demo, and since when (null = clear it).
    const benches = new Map<string, LiveBench>();
    const approvalOf = (l: AutotradeStrategy) => ((l.stats as { approvedLive?: LiveApproval } | null)?.approvedLive ?? null) as LiveApproval;
    // Lanes live retired before it kept this record count from when they were last graded.
    const benchOf = (l: AutotradeStrategy): LiveBench =>
      (l.stats as { benchedLive?: LiveBench } | null)?.benchedLive ??
      (l.stage === "retired" && l.gradedAt ? { at: new Date(l.gradedAt).toISOString(), why: l.stageReason ?? "retired on live" } : null);
    const demoStats = (l: AutotradeStrategy) => demoSince(`${l.playbook}|${l.symbol}`, approvalOf(l) ? null : (benchOf(l)?.at ?? null));
    const proofFor = (l: AutotradeStrategy) => {
      const p = demoProof(demoStats(l));
      const b = approvalOf(l) ? null : benchOf(l);
      return b ? { ...p, why: `${p.why} (only demo trades since live sent it back on ${b.at.slice(0, 10)} count; ${b.why})` } : p;
    };
    // Live's own trades on a lane since it was approved.
    const ownSince = (l: AutotradeStrategy) => {
      const from = new Date(approvalOf(l)?.at ?? nowIso).getTime();
      const rows = (closedReal as RealRow[]).filter((t) => t.strategyId === l.id && t.side !== "adjust" && t.closedAt && new Date(t.closedAt).getTime() >= from);
      return realStats(rows.map(toR), rows.length);
    };
    const nowIso = new Date().toISOString();
    // Each lane's own grade before LIVE's demo-proof rule (small account mode reads it).
    const ownStages = new Map<string, Stage>();
    const gateLive = (st: { stage: Stage; why: string }, lane: AutotradeStrategy): { stage: Stage; why: string } => {
      ownStages.set(lane.id, st.stage);
      if (acct.environment !== "live") return st;
      const g = liveGate(st, {
        approval: approvalOf(lane),
        proof: proofFor(lane),
        record: liveRecord(ownSince(lane)),
        demoLosing: (demoStats(lane)?.avgR ?? 1) <= 0,
        grandfather,
        oldRuleTraded: oldRuleTraded(lane),
        now: nowIso,
      });
      approvals.set(lane.id, g.approval);
      benches.set(lane.id, g.approval ? null : g.stage === "benched" || g.stage === "retired" ? { at: nowIso, why: g.why.slice(0, 300) } : benchOf(lane));
      return { stage: g.stage, why: g.why };
    };
    /** Pooled results decide first; then this account's own record can still bench a lane that loses here. */
    const withReal = (st: { stage: Stage; why: string }, lane: AutotradeStrategy, backtestAvgR?: number | null) => {
      // A lane demo promoted is judged on live's own trades since then (liveRecord, in gateLive).
      if (acct.environment === "live" && (approvalOf(lane)?.by === "demo" || proofFor(lane).ok)) return st;
      const pooled = pooledFor(lane);
      const own = realFor(lane.id);
      const a = applyRealResults(st, pooled, backtestAvgR);
      // This account's own record can only hold a lane back here, never promote it past the pool.
      const b0 = applyRealResults(a, own, backtestAvgR);
      const b = b0.stage === "active" && a.stage !== "active" ? a : b0;
      const rank: Record<string, number> = { active: 3, probation: 2, learning: 1, benched: 0, retired: 0 };
      return (rank[b.stage] ?? 0) < (rank[a.stage] ?? 0) ? { stage: b.stage, why: `${b.why} on this account` } : a;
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

    // Every account, LIVE included, grades its own lanes on its own broker's data and finds its own
    // trades. Real results are pooled across the bots (collective data); nothing is copied from demo.
    const graded: Array<{ lane: AutotradeStrategy; stats: LaneStats | null; stage: Stage; why: string; settled?: boolean; historyDays?: number }> = [];
    {
    // Lanes a LIVE account once copied from its demo carry the demo's grade: they're graded fresh here.
    const copied = (l: AutotradeStrategy) => /same as demo/i.test(l.stageReason ?? "");
    // Retired lanes are done: never graded or backtested again (unless the retirement was copied from demo).
    // Scalp lanes graded under older scalp rules (retired ones too) are backtested again.
    const staleScalp = (l: AutotradeStrategy) => l.playbook === "scalp_5m" && ((l.stats as { scalpVersion?: number } | null)?.scalpVersion ?? 1) < SCALP.version;
    let live = lanes.filter((l) => (l.stage !== "retired" || acct.environment === "live" || copied(l) || staleScalp(l)) && playbookByKey(l.playbook ?? ""));
    // LIVE grades only its approved lanes and the ones demo has proven (they're added now). Every other
    // lane is in demo training: no live backtest, never benched or retired by live (retired ones come
    // back), so a lane demo proves later can still be added.
    if (acct.environment === "live") {
      const training = lanes.filter((l) => {
        if (!playbookByKey(l.playbook ?? "") || approvalOf(l)) return false;
        if (grandfather && oldRuleTraded(l)) return false;
        return !proofFor(l).ok;
      });
      const ids = new Set(training.map((l) => l.id));
      for (const lane of training) {
        const p = proofFor(lane);
        approvals.set(lane.id, null);
        benches.set(lane.id, benchOf(lane));
        graded.push({ lane, stats: null, stage: "learning", why: `in demo training: ${p.why}` });
      }
      live = live.filter((l) => !ids.has(l.id));
    }
    // The trail study (demo, measurement only): each backtested entry is also managed with LATE_TRAIL.
    const altTrail = acct.environment === "live" ? undefined : LATE_TRAIL;
    // Settled lanes keep their stored backtest; only real trades move them (a copied backtest doesn't count).
    const storedOf = (l: AutotradeStrategy) => (copied(l) || staleScalp(l) ? null : ((l.stats as (LaneStats & { settled?: boolean; historyDays?: number }) | null) ?? null));
    // Settled lanes without a confluence study get one more backtest to measure it.
    // Settled lanes skip backtests, unless their trades were tagged before the current tag set
    // (GRADING.tagsVersion: price action + setup edge): then once more, so they learn the new reads.
    const settledLane = (l: AutotradeStrategy) => storedOf(l)?.settled === true && !!storedOf(l)?.confluence && (storedOf(l) as { tagsVersion?: number } | null)?.tagsVersion === GRADING.tagsVersion;
    for (const lane of live.filter(settledLane)) {
      const stats = storedOf(lane)!;
      const { stage, why } = gateLive(promoteSettled(withReal(stageFor(stats), lane, stats.avgR), stats, true, pooledFor(lane)), lane);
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
      // The market's typical spread (median of the last 24h, spreadWatch.ts) when known: one quote
      // at grading time can be an off-hours spread far wider than the hours the lanes trade.
      const typical = normalSpread(`${acct.id}:${sym}`);
      if (typical !== null && typical > 0) spread = typical;
      // Hourly history first: the month / week volume profiles (rangeProfile.ts) are key levels for every lane.
      let hourly: Bar[] | null = null;
      try {
        hourly = (await client.getBarsRange(acct.brokerAccNum, ins, "1H", TF_MS["1H"], now - HISTORY_DAYS["1H"] * 86_400_000, now)).filter((b) => b.t + TF_MS["1H"] <= now);
        registerProfileBars(sym, hourly);
      } catch (err) {
        if (/rate/i.test(err instanceof Error ? err.message : String(err))) throw err;
      }
      for (const tf of ["5m", "15m", "1H"] as const) {
        const tfLanes = symLanes.filter((l) => playbookByKey(l.playbook ?? "")?.timeframe === tf);
        if (!tfLanes.length) continue;
        let bars;
        try {
          bars = tf === "1H" && hourly ? hourly : await client.getBarsRange(acct.brokerAccNum, ins, tf, TF_MS[tf], now - HISTORY_DAYS[tf] * 86_400_000, now);
          bars = bars.filter((b) => b.t + TF_MS[tf] <= now);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          for (const lane of tfLanes) graded.push({ lane, stats: null, stage: (lane.stage as Stage) ?? "learning", why: `History unavailable: ${msg}` });
          if (/rate/i.test(msg)) throw err;
          continue;
        }
        // One confluence tagger per symbol and timeframe (it only depends on the bars).
        const tag = laneTagger(bars, TF_MS[tf], tfLanes[0]!.symbol);
        for (const lane of tfLanes) {
          const pb = playbookByKey(lane.playbook ?? "")!;
          // Let web requests and the trading loop run between backtests.
          await new Promise((r) => setImmediate(r));
          const trades = pb.type === "mtf_pattern" ? await simulateMtfLane(bars, pb, { spread, symbol: sym, tag, altTrail }) : await simulateLane(bars, pb, { spread, symbol: sym, tag, altTrail });
          if (altTrail) studied.push(...trades);
          const stats = gradeLane(trades, now);
          const graded0 = withReal(stageFor(stats), lane, stats.avgR);
          const settled = graded0.stage !== "benched" && isSettled(stats, HISTORY_DAYS[tf]);
          const { stage, why } = gateLive(promoteSettled(graded0, stats, settled, pooledFor(lane)), lane);
          graded.push({ lane, stats, stage, why: settled ? `${why} (settled: ${HISTORY_DAYS[tf]}d backtest ≥ 40% wins, no more backtests)` : why, settled, historyDays: HISTORY_DAYS[tf] });
        }
      }
    }

    // Benched on evidence (backtest or real trades): demo retires it for good; LIVE sends it back
    // to demo, where new demo trades can prove it again.
    for (const g of graded) {
      if (acct.environment === "live" && benches.get(g.lane.id) && (g.stage === "benched" || g.stage === "retired")) {
        g.stage = "learning";
        g.why = `Sent back to demo: ${g.why}`;
        continue;
      }
      if (g.stage === "benched" && g.stats) {
        g.stage = "retired";
        g.why = `Retired: ${g.why}`;
      }
    }
    }

    // Best qualified lane per symbol trades; everything else is switched off.
    const env = acct.environment === "live" ? "live" : "demo";
    // Same risk rules on demo and live; only which lanes trade differs (owner, Dec 16):
    // demo tests and learns (probation lanes at half size), LIVE takes proven lanes only.
    const prof = RISK_PROFILES[profileOf((acct as { riskProfile?: string }).riskProfile)];
    // Every qualifying lane is switched on; the risk rules still allow only
    // one open position per symbol, so the first setup to fire takes it.
    let pickedIds = new Set(graded.filter((g) => riskScaleFor(g.stage, env as "demo" | "live", prof.probation) > 0).map((g) => g.lane.id));
    // Each lane's real record: the bots' real trades on its playbook and market (all accounts)
    // plus the owner's hand trades its signal matched (manualStudy.ts). Kept with the stats.
    const recordOf = (lane: AutotradeStrategy): GateRecord | null => {
      const r = pooledFor(lane);
      if (!r || !r.closed || r.avgR === null) return null;
      return { n: r.rCount ?? r.closed, winRate: r.wins / r.closed, avgR: r.avgR, hand: manualEvidenceFor(lane.playbook, lane.symbol).length };
    };
    const records = new Map(graded.map((g) => [g.lane.id, recordOf(g.lane)]));
    // Aggressive: the best setups only (riskProfile.ts laneGate), by backtest or real record,
    // the best per market, a handful at most. Lanes still learning or on probation can get in
    // on their real record; benched and retired lanes can't.
    const gateWhy = new Map<string, string>();
    const starterIds = new Set<string>();
    // Aggressive's gate (best setups only) picks what LIVE trades. On demo the gate's picks
    // trade full size and the other proven / probation lanes keep being tested by stage.
    const gateLimits = !!prof.laneGate && env === "live";
    let gatePicks = new Set<string>();
    if (prof.laneGate) {
      const gated = pickGatedLanes(
        graded.map((g) => ({ id: g.lane.id, symbol: g.lane.symbol, stage: benches.get(g.lane.id) ? "benched" : g.stage, stats: { ...(g.stats ?? {}), record: records.get(g.lane.id) ?? null } as GateStats })),
        prof.laneGate,
      );
      gatePicks = gated.on;
      if (gateLimits) {
        pickedIds = new Set(gated.on);
        for (const [id, r] of gated.why) gateWhy.set(id, r);
        // Starter size (riskProfile.ts STARTER): with-trend lanes with an edge that missed the
        // gate stay on too; the runner trades them at the broker's minimum lot only.
        for (const g of graded) {
          if (pickedIds.has(g.lane.id)) continue;
          const st = starterQualifies(g.lane.playbook, g.stage, { ...(g.stats ?? {}), record: records.get(g.lane.id) ?? null } as GateStats, prof.laneGate.minRecordTrades);
          if (!st.ok) continue;
          pickedIds.add(g.lane.id);
          starterIds.add(g.lane.id);
        }
      } else {
        for (const id of gated.on) pickedIds.add(id);
      }
    }
    // Small account mode (smallAccount.ts): lanes whose backtest still shows an edge trade at the
    // minimum lot too, LIVE included (the runner allows learning lanes only after a session with no trade).
    const smallIds = new Set<string>();
    const smallOn = smallActive((riskStateOf((acct as { riskState?: unknown }).riskState) as { small?: unknown }).small, acct.lastCashBalance ?? acct.lastEquity);
    if (smallOn) {
      for (const g of graded) {
        if (pickedIds.has(g.lane.id)) continue;
        const own = ownStages.get(g.lane.id) ?? g.stage;
        if (g.stage === "benched" || g.stage === "retired" || benches.get(g.lane.id)) continue;
        if (!smallLaneQualifies(own, { ...(g.stats ?? {}), record: records.get(g.lane.id) ?? null } as SmallLaneStats, true).ok) continue;
        pickedIds.add(g.lane.id);
        smallIds.add(g.lane.id);
      }
    }
    // Demo's winners are added to what LIVE already trades: one the aggressive gate leaves out is
    // on too, at the minimum lot (the size demo tested it at), until live's own record drops it.
    const promotedIds = new Set<string>();
    if (gateLimits) {
      for (const g of graded) {
        if (g.stage !== "active" || approvals.get(g.lane.id)?.by !== "demo" || (pickedIds.has(g.lane.id) && !smallIds.has(g.lane.id))) continue;
        // Approved under the old bar with too few demo trades: not added until demo has enough.
        if ((demoStats(g.lane)?.rCount ?? 0) < DEMO_PROOF.minTrades) continue;
        smallIds.delete(g.lane.id);
        pickedIds.add(g.lane.id);
        promotedIds.add(g.lane.id);
      }
    }
    // Sprint (sprint.ts, demo only): the entry agent and trend pullback lanes with a backtest edge,
    // learning ones included, switch on for sprint trades.
    const sprintIds = new Set<string>();
    if (sprintOn((riskStateOf((acct as { riskState?: unknown }).riskState) as { sprint?: unknown }).sprint, acct.environment)) {
      for (const g of graded) {
        if (g.stage === "benched" || g.stage === "retired") continue;
        const own = ownStages.get(g.lane.id) ?? g.stage;
        if (!sprintLaneQualifies(g.lane.playbook, own, { ...(g.stats ?? {}), record: records.get(g.lane.id) ?? null } as never, g.lane.rewardRiskRatio).ok) continue;
        if (!pickedIds.has(g.lane.id)) sprintIds.add(g.lane.id);
        pickedIds.add(g.lane.id);
      }
    }
    const baseRisk = effectiveRiskPct(acct, null, acct.lastEquity);
    let trading = 0;
    const changes: string[] = [];
    for (const g of graded) {
      const on = pickedIds.has(g.lane.id);
      // A lane the gate picked trades full size (the profile's own risk); otherwise by stage.
      const scale = gateLimits ? (on ? 1 : 0) : gatePicks.has(g.lane.id) ? 1 : riskScaleFor(g.stage, env, prof.probation);
      if (on) trading++;
      const why = on
        ? sprintIds.has(g.lane.id)
          ? `${g.why}; sprint setup: on for sprint trades`
          : promotedIds.has(g.lane.id)
          ? `${g.why}; added from demo at the minimum lot`
          : smallIds.has(g.lane.id)
          ? `${g.why}; small account mode: minimum lot`
          : starterIds.has(g.lane.id)
          ? `${g.why}; starter size on aggressive (minimum lot, 1:2+ with the trend): ${gateWhy.get(g.lane.id) ?? "outside the best-setups list"}`
          : g.why
        : gateWhy.has(g.lane.id)
          ? `${g.why}; off on aggressive: ${gateWhy.get(g.lane.id)}`
          : riskScaleFor(g.stage, env, prof.probation) > 0
            ? `${g.why}; another playbook on ${g.lane.symbol} scores higher`
            : g.stage === "probation"
              ? `${g.why}; LIVE trades proven (active) lanes only; demo tests it`
              : g.why;
      await db
        .update(autotradeStrategiesTable)
        .set({
          stage: g.stage,
          stageReason: why,
          stats: g.stats
            ? ({ ...g.stats, ownStage: ownStages.get(g.lane.id) ?? g.stage, record: records.get(g.lane.id) ?? null, realOrders: realOrders.get(g.lane.id) ?? 0, version: GRADING.version, tagsVersion: GRADING.tagsVersion, settled: g.settled === true, historyDays: g.historyDays ?? null, ...(g.lane.playbook === "scalp_5m" ? { scalpVersion: SCALP.version } : {}), ...(approvals.has(g.lane.id) ? { approvedLive: approvals.get(g.lane.id), benchedLive: benches.get(g.lane.id) ?? null } : {}) } as any)
            : approvals.has(g.lane.id) && g.lane.stats
              ? ({ ...(g.lane.stats as object), approvedLive: approvals.get(g.lane.id), benchedLive: benches.get(g.lane.id) ?? null } as any)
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
    if (grandfather) {
      await db.insert(autotradeEventsTable).values({ id: randomUUID(), accountId: acct.id, kind: "repair", message: "live-approvals-grandfathered" } as any);
    }
    if (acct.environment === "live") {
      const seen = (await db.select({ id: autotradeEventsTable.id }).from(autotradeEventsTable).where(and(eq(autotradeEventsTable.accountId, acct.id), eq(autotradeEventsTable.kind, "repair"), eq(autotradeEventsTable.message, LIVE_RULES_MARKER))).limit(1)) as unknown[];
      if (!seen.length) await db.insert(autotradeEventsTable).values({ id: randomUUID(), accountId: acct.id, kind: "repair", message: LIVE_RULES_MARKER } as any);
    }
    lastGraded.set(acct.id, Date.now());
    lastChanges.set(acct.id, changes.length);
    pipelineStatus[acct.id] = { at: Date.now(), lanes: graded.length, trading, error: null, running: false };
    const study = trailStudy(studied);
    if (study) {
      const r = (x: number) => `${x >= 0 ? "+" : ""}${x.toFixed(3)}R`;
      logger.info(`[autotrade] trail study ${acct.label}: ${study.n} backtested entries, today's trail ${r(study.now)} a trade, stop left alone until +1R ${r(study.alt)} a trade (difference ${r(study.diff)}, t ${study.t === null ? "n/a" : study.t.toFixed(1)}); measurement only`);
    }
    await logEvent({
      accountId: acct.id,
      kind: "pipeline",
      message: `Graded ${graded.length} strategy lanes (pooled real results from all bots)${acct.environment === "live" ? ", LIVE grades its own" : ""}: ${trading} trading${prof.laneGate ? ` (aggressive: high-probability lanes only, best per market, ${prof.laneGate.maxLanes} max${starterIds.size ? `; ${starterIds.size} more at starter size` : ""})` : ""}${smallIds.size ? ` (small account mode: ${smallIds.size} more at the minimum lot)` : ""}${promotedIds.size ? ` (added from demo: ${promotedIds.size} more at the minimum lot)` : ""}${sprintIds.size ? ` (sprint: ${sprintIds.size} more sprint setups)` : ""}. ${learningSummary(graded, pooledFor)}${changes.length ? `. Changes: ${changes.slice(0, 12).join("; ")}${changes.length > 12 ? ` (+${changes.length - 12} more)` : ""}` : ", no changes"}`,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    pipelineStatus[acct.id] = { ...(pipelineStatus[acct.id] ?? { at: 0, lanes: 0, trading: 0 }), error: msg, running: false };
    // Try again in 30 minutes rather than waiting for the next session.
    lastGraded.set(acct.id, 0);
    retryAfter.set(acct.id, Date.now() + 30 * 60_000);
    logger.warn(`[autotrade] pipeline grading failed for ${acct.label}: ${msg}`);
  } finally {
    running.delete(acct.id);
  }
}

/** The demo account a live account copies its lanes from (laneSource.ts), or null. */
export async function laneSourceFor(acct: AutotradeAccount): Promise<AutotradeAccount | null> {
  const accounts = (await db.select().from(autotradeAccountsTable)) as AutotradeAccount[];
  const gradedAt = new Map<string, number>(
    (
      await db
        .select({ id: autotradeStrategiesTable.accountId, at: sql<Date | null>`max(${autotradeStrategiesTable.gradedAt})` })
        .from(autotradeStrategiesTable)
        .where(eq(autotradeStrategiesTable.managed, true))
        .groupBy(autotradeStrategiesTable.accountId)
    ).map((r: { id: string; at: Date | string | null }) => [r.id, r.at ? new Date(r.at).getTime() : 0]),
  );
  const pick = pickLaneSource(
    acct as AutotradeAccount & { laneSourceAccountId?: string | null; propFirm?: string | null },
    accounts.map((a) => ({ id: a.id, environment: a.environment, provider: a.provider, server: a.server, email: a.email, propFirm: (a as { propFirm?: string | null }).propFirm ?? null, gradedAt: gradedAt.get(a.id) ?? 0 })),
  );
  return pick ? accounts.find((a) => a.id === pick.id) ?? null : null;
}

/** One line on what real trades taught this pass: lanes judged, benched, demoted, promoted, best and worst. */
function learningSummary(graded: Array<{ lane: AutotradeStrategy; stage: Stage; why: string }>, pooledFor: (l: AutotradeStrategy) => RealStats | null): string {
  const judged = graded.filter((g) => /real \S+R avg over/.test(g.why) || /real trades losing|stopped working lately|real edge gone|proven with real trades/.test(g.why));
  const count = (re: RegExp) => graded.filter((g) => re.test(g.why)).length;
  const scored = graded
    .map((g) => ({ g, r: pooledFor(g.lane) }))
    .filter((x): x is { g: (typeof graded)[number]; r: RealStats } => !!x.r && x.r.avgR !== null && (x.r.rCount ?? x.r.closed) >= REAL_RULES.minClosed)
    .sort((a, b) => b.r.avgR! - a.r.avgR!);
  const name = (x: { g: { lane: AutotradeStrategy }; r: RealStats }) => `${x.g.lane.symbol} ${x.g.lane.playbook} ${x.r.avgR! >= 0 ? "+" : ""}${x.r.avgR!.toFixed(2)}R/${x.r.rCount ?? x.r.closed}`;
  const best = scored[0];
  const worst = scored.at(-1);
  return `Learning: ${judged.length} lanes judged on real trades (${count(/proven with real trades/)} promoted, ${count(/real edge gone/)} demoted, ${count(/real trades losing|stopped working lately/)} benched)${best ? `; best ${name(best)}` : ""}${worst && worst !== best ? `; worst ${name(worst)}` : ""}`;
}

/**
 * Real trades per playbook and symbol across every GenesisFX bot account (demo and
 * live, not prop): the collective record each account grades against.
 */
async function pooledResults(acct: AutotradeAccount): Promise<{ all: Map<string, RealStats>; demoSince: (key: string, since: string | null) => RealStats | null }> {
  const accounts = ((await db.select().from(autotradeAccountsTable)) as AutotradeAccount[]).filter(
    (a) => a.provider === acct.provider && !(a as { propFirm?: string | null }).propFirm,
  );
  const ids = accounts.map((a) => a.id);
  if (!ids.length) return { all: new Map(), demoSince: () => null };
  const demoIds = new Set(accounts.filter((a) => a.environment !== "live").map((a) => a.id));
  const strategies = (await db
    .select({ id: autotradeStrategiesTable.id, playbook: autotradeStrategiesTable.playbook, symbol: autotradeStrategiesTable.symbol, stats: autotradeStrategiesTable.stats })
    .from(autotradeStrategiesTable)
    .where(inArray(autotradeStrategiesTable.accountId, ids))) as Array<{ id: string; playbook: string | null; symbol: string; stats: unknown }>;
  // Live losses on a lane demo promoted are live's to act on: they never retire it on demo, where it has to prove itself again.
  const promoted = new Set(
    strategies.filter((x) => { const s = x.stats as { approvedLive?: LiveApproval; benchedLive?: LiveBench } | null; return s?.approvedLive?.by === "demo" || !!s?.benchedLive; }).map((x) => x.id),
  );
  const keyOf = new Map(strategies.map((x) => [x.id, `${x.playbook}|${x.symbol}`]));
  const trades = (await db
    .select({ accountId: autotradeTradesTable.accountId, strategyId: autotradeTradesTable.strategyId, pnl: autotradeTradesTable.pnl, side: autotradeTradesTable.side, entry: autotradeTradesTable.entryPrice, exit: autotradeTradesTable.exitPrice, risk: autotradeTradesTable.risk, closedAt: autotradeTradesTable.closedAt })
    .from(autotradeTradesTable)
    .where(and(inArray(autotradeTradesTable.accountId, ids), ne(autotradeTradesTable.side, "adjust")))
    .orderBy(autotradeTradesTable.closedAt)) as Array<{ accountId: string; strategyId: string | null; pnl: number | null; side: string; entry: number; exit: number | null; risk: number | null; closedAt: Date | string | null }>;
  const groups = new Map<string, Array<{ pnl: number | null; r: number | null }>>();
  const demoGroups = new Map<string, Array<{ pnl: number | null; r: number | null; at: number }>>();
  for (const t of trades) {
    const k = t.strategyId ? keyOf.get(t.strategyId) : undefined;
    if (!k) continue;
    const r = t.risk && t.exit !== null ? ((t.side === "sell" ? -1 : 1) * (t.exit - t.entry)) / t.risk : null;
    const fromLive = !demoIds.has(t.accountId);
    if (acct.environment === "live" || !fromLive || !promoted.has(t.strategyId!)) (groups.get(k) ?? groups.set(k, []).get(k)!).push({ pnl: t.pnl, r });
    if (demoIds.has(t.accountId)) (demoGroups.get(k) ?? demoGroups.set(k, []).get(k)!).push({ pnl: t.pnl, r, at: t.closedAt ? new Date(t.closedAt).getTime() : 0 });
  }
  // Training: the owner's hand trades that a lane's signal matched count as evidence for that lane
  // (shared pool only; demo proof still needs demo trades). Oldest first, like the rest.
  for (const [k, rows] of Object.entries(manualStudy()?.evidence ?? {})) {
    (groups.get(k) ?? groups.set(k, []).get(k)!).unshift(...rows);
  }
  const toStats = (m: Map<string, Array<{ pnl: number | null; r: number | null }>>) => new Map([...m].map(([k, rows]) => [k, realStats(rows, rows.length)]));
  const demoSince = (key: string, since: string | null) => {
    const rows = (demoGroups.get(key) ?? []).filter((x) => !since || x.at > new Date(since).getTime());
    return rows.length ? realStats(rows, rows.length) : null;
  };
  return { all: toStats(groups), demoSince };
}

/** Tags each backtest entry with what every confluence said, using only bars closed by then. */
function laneTagger(bars: Bar[], tfMs: number, symbol: string): Tagger {
  const series = smaSeriesFrom(bars, tfMs);
  return (window, idea) => {
    const at = idea.barTime + tfMs;
    // edge / pa: the setup-edge equation (setupScore.ts), so every lane learns whether it pays here.
    return withProfileSymbol(symbol, () => ({ ...volumeTags(window, idea.side), sma: smaTag(series, at, idea.side), session: sessionTag(at), candles: candleTag(window, idea.side), ...edgeTags(window, idea.side), gap: gapTag(window, idea.side, symbol) }));
  };
}

const LIVE_SYNC_MS = 60 * 60_000;
/** Bumped when live's grading rules change: a live account without it grades right away. */
const LIVE_RULES_MARKER = "live-rules-v2";
let demoCloseCache: { at: number; latest: number } = { at: 0, latest: 0 };
/** Whether a demo account closed a trade after `since` (cached a minute). */
async function demoClosedSince(since: number): Promise<boolean> {
  if (Date.now() - demoCloseCache.at > 60_000) {
    const [r] = (await db
      .select({ latest: sql<Date | null>`max(${autotradeTradesTable.closedAt})` })
      .from(autotradeTradesTable)
      .innerJoin(autotradeAccountsTable, eq(autotradeAccountsTable.id, autotradeTradesTable.accountId))
      .where(ne(autotradeAccountsTable.environment, "live"))
      .catch(() => [{ latest: null }])) as Array<{ latest: Date | string | null }>;
    demoCloseCache = { at: Date.now(), latest: r?.latest ? new Date(r.latest).getTime() : 0 };
  }
  return demoCloseCache.latest > since;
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
      // A live account that hasn't had its approvals set up yet (demo → live rule) grades now.
      const noApprovals =
        acct.environment === "live" &&
        !(
          (await db
            .select({ id: autotradeEventsTable.id })
            .from(autotradeEventsTable)
            .where(and(eq(autotradeEventsTable.accountId, acct.id), eq(autotradeEventsTable.kind, "repair"), eq(autotradeEventsTable.message, LIVE_RULES_MARKER)))
            .limit(1)) as unknown[]
        ).length;
      lastGraded.set(acct.id, stale || noApprovals ? 0 : last);
    }
    if ((retryAfter.get(acct.id) ?? 0) > Date.now()) continue;
    // Live picks up demo results within the hour: new demo trades closed since live last graded
    // (a lane may now pass on demo, or stop passing) re-grade it, at most hourly.
    const liveSync = acct.environment === "live" && (await demoClosedSince(lastGraded.get(acct.id) ?? 0)) && Date.now() - (lastGraded.get(acct.id) ?? 0) >= LIVE_SYNC_MS;
    if (liveSync || gradeDue(lastGraded.get(acct.id) ?? 0, new Date())) {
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

/**
 * Going live: the live account takes its demo's risk settings (not its lanes or
 * trades: live grades its own lanes, with real results pooled across the bots),
 * and the demo bot is switched off. Returns the demo it copied from, or null.
 */
export async function copyDemoToLive(live: AutotradeAccount, opts: { turnDemoOff: boolean }): Promise<AutotradeAccount | null> {
  if (live.environment !== "live") return null;
  const demo = await laneSourceFor(live);
  if (!demo) return null;
  const risk = riskFieldsFrom(demo as unknown as RiskFields & { lastEquity: number | null });
  await db.update(autotradeAccountsTable).set({ ...risk, updatedAt: new Date() } as any).where(eq(autotradeAccountsTable.id, live.id));
  await logEvent({
    accountId: live.id,
    kind: "settings",
    message: `Risk settings copied from demo ${demo.label} (live grades its own lanes and finds its own trades): (${risk.riskProfile}, ${risk.riskPerTradePct}% a trade, daily loss ${risk.maxDailyLossPct}%, ${risk.maxOpenPositions} open, ${risk.maxTradesPerDay} trades/day, session ${risk.sessionStartUtc}–${risk.sessionEndUtc} UTC)`,
  });
  if (opts.turnDemoOff && demo.enabled) {
    await db.update(autotradeAccountsTable).set({ enabled: false, updatedAt: new Date() }).where(eq(autotradeAccountsTable.id, demo.id));
    await logEvent({ accountId: demo.id, kind: "halt", message: `Bot turned off: ${live.label} went LIVE with this demo's risk settings` });
  }
  const fresh = (await accountById(live.id)) ?? live;
  regradeSoon(fresh);
  return demo;
}

/** Regrade button: the account grades its own lanes now (with the latest pooled results). */
export async function syncLanesFromDemo(live: AutotradeAccount): Promise<{ demo: AutotradeAccount; changed: number } | null> {
  lastGraded.set(live.id, 0);
  await gradeAccount(live);
  return { demo: live, changed: lastChanges.get(live.id) ?? 0 };
}
