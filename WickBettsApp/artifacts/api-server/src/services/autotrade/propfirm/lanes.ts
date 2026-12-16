// Prop bot lanes: the GenesisFX playbooks (pipeline.ts PLAYBOOKS) on each CME
// micro, at fixed reward:risk 1:2, 1:3 and 1:4. Each lane is replayed on
// Databento futures bars with the prop rules applied (no profit on the fill
// bar since the bot holds ≥ 2 min, trailing from the first profit, 2 ticks of
// costs), graded and staged with the same rules as the GenesisFX pipeline.
//
// The same playbook on the GenesisFX CFD of the same market (autotrade
// strategies) is a second measurement of the edge: its stats are combined
// with the futures replay (quant.combineEvidence) and shown with the lane.

import { gradeDue } from "../sessions.js";
import { and, eq } from "drizzle-orm";
import { db, autotradeStrategiesTable, propLanesTable, type PropLane } from "../../../lib/db.js";
import { logger } from "../../../lib/logger.js";
import { PLAYBOOKS, TF_MS, evaluatorForPlaybook, gradeLane, mtfEntry, orbParams, playbookByKey, simulateLane, simulateMtfLane, stageFor, type LaneStats, type Playbook, type SimTrade } from "../pipeline.js";
import { closedBars, type Bar, type TradeIdea } from "../strategy.js";
import { detectThesis } from "../patterns.js";
import { evaluateOrbRetest } from "../orb.js";
import { FUTURES_ROOT, FUTURES_SYMBOLS, databentoKey, futuresBars } from "../databento.js";
import type { CanonSymbol } from "../symbols.js";
import { combineEvidence } from "./quant.js";

export const PROP_RRS = [2, 3, 4] as const;
export const PROP_HISTORY_DAYS = 60;

export const laneId = (playbook: string, symbol: string, rr: number) => `${playbook}|${symbol}|${rr}`;

export interface PropLaneStats extends LaneStats {
  /** Same playbook on the GenesisFX CFD (structural targets), if graded there. */
  shared?: { stage: string; avgR: number; winRate: number; trades: number; combinedAvgR: number } | null;
}

let running = false;
let lastRun = 0;
export function propGradingStatus() {
  return { running, lastRun: lastRun || null };
}

/** Replays one playbook at one R:R on bars already fetched for its timeframe. */
export async function replayPropLane(pb: Playbook, sym: string, rr: number, bars: Bar[], tick: number): Promise<SimTrade[]> {
  // Break-even at 20% to target comes with the shared trailing stop (trailing.ts).
  const opts = { spread: 2 * tick, symbol: sym, fixedRR: rr, noTargetOnFillBar: true };
  return pb.type === "mtf_pattern" ? simulateMtfLane(bars, pb, opts) : simulateLane(bars, pb, opts);
}

/** Grades every lane (sequential; yields to the event loop inside the replays). */
export async function gradePropLanes(force = false): Promise<{ graded: number; skipped?: string }> {
  if (running) return { graded: 0, skipped: "already running" };
  if (!databentoKey()) return { graded: 0, skipped: "DATABENTO_API_KEY is not set" };
  // Before every session (sessions.ts gradeDue), like the GenesisFX lanes.
  if (!force && !gradeDue(lastRun, new Date())) return { graded: 0, skipped: "graded this session" };
  running = true;
  let graded = 0;
  try {
    const now = Date.now();
    const from = now - PROP_HISTORY_DAYS * 86_400_000;
    const cfd = (await db.select().from(autotradeStrategiesTable).where(eq(autotradeStrategiesTable.managed, true))) as Array<{ playbook: string | null; symbol: string; stage: string; stats: unknown }>;
    for (const sym of FUTURES_SYMBOLS) {
      const fut = FUTURES_ROOT[sym]!;
      const byTf = new Map<number, Bar[]>();
      for (const pb of PLAYBOOKS) {
        const tf = TF_MS[pb.timeframe];
        if (!byTf.has(tf)) {
          try {
            byTf.set(tf, closedBars(await futuresBars(sym, tf, from, now), tf, now));
          } catch (err) {
            logger.warn(`[prop] ${sym} ${pb.timeframe} history: ${err instanceof Error ? err.message : String(err)}`);
            byTf.set(tf, []);
          }
        }
        const bars = byTf.get(tf)!;
        if (bars.length < 300) continue;
        const days = Math.max(1, (bars.at(-1)!.t - bars[0]!.t) / 86_400_000);
        const tradingDays = Math.max(1, (days * 5) / 7);
        const shared = cfd.find((l) => l.playbook === pb.key && l.symbol === sym) ?? null;
        for (const rr of PROP_RRS) {
          const trades = await replayPropLane(pb, sym, rr, bars, fut.tick);
          const stats: PropLaneStats = gradeLane(trades, now);
          const s = shared?.stats as LaneStats | null | undefined;
          if (s && typeof s.avgR === "number") {
            const comb = combineEvidence({ avgR: stats.avgR, winRate: stats.winRate, weight: stats.weight }, { avgR: s.avgR, winRate: s.winRate, weight: s.weight ?? s.trades });
            stats.shared = { stage: shared!.stage, avgR: s.avgR, winRate: s.winRate, trades: s.trades, combinedAvgR: comb?.avgR ?? stats.avgR };
          }
          const st = stageFor(stats);
          const id = laneId(pb.key, sym, rr);
          const row = {
            playbook: pb.key,
            symbol: sym,
            rr,
            stage: st.stage,
            stageReason: st.why,
            stats: stats as any,
            rs: trades.slice(-200).map((t) => t.r),
            tradesPerDay: trades.length / tradingDays,
            historyDays: Math.round(days),
            gradedAt: new Date(),
            updatedAt: new Date(),
          };
          await db.insert(propLanesTable).values({ id, ...row }).onConflictDoUpdate({ target: propLanesTable.id, set: row });
          graded++;
        }
      }
    }
    lastRun = Date.now();
    logger.info(`[prop] graded ${graded} prop lanes`);
  } catch (err) {
    logger.warn(`[prop] grading failed: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    running = false;
  }
  return { graded };
}

export async function allPropLanes(): Promise<PropLane[]> {
  return (await db.select().from(propLanesTable)) as PropLane[];
}

/** Lanes a prop account may trade: proven (active) only, evaluation and funded alike (owner, Dec 16). */
export function tradableLanes(lanes: PropLane[], phase: "eval" | "funded", rrs: number[] = [...PROP_RRS]): PropLane[] {
  return lanes.filter((l) => rrs.includes(l.rr) && l.stage === "active");
}

// ── Live signal ─────────────────────────────────────────────────────────────

/** Every lane asks for the same few symbol/timeframe series each minute: share them for 20 s. */
const barCache = new Map<string, { at: number; from: number; bars: Bar[] }>();
async function liveBars(sym: CanonSymbol, tfMs: number, fromMs: number, nowMs: number): Promise<Bar[]> {
  const k = `${sym}|${tfMs}`;
  const hit = barCache.get(k);
  if (hit && nowMs - hit.at < 20_000 && hit.from <= fromMs) return hit.bars.filter((b) => b.t >= Math.floor(fromMs / tfMs) * tfMs);
  const bars = await futuresBars(sym, tfMs, fromMs, nowMs);
  barCache.set(k, { at: nowMs, from: fromMs, bars });
  return bars;
}

/** The lane's idea on the bar that just closed (target forced to the lane's R:R). Null = nothing. */
export async function propLaneIdea(lane: Pick<PropLane, "playbook" | "symbol" | "rr">, nowMs: number): Promise<{ idea: TradeIdea; closed: Bar[]; tfMs: number } | null> {
  const pb = playbookByKey(lane.playbook);
  const sym = lane.symbol as CanonSymbol;
  if (!pb || !FUTURES_ROOT[sym]) return null;
  const tfMs = TF_MS[pb.timeframe];
  let evaluate: (b: Bar[]) => TradeIdea | null;
  let window = 200;
  if (pb.type === "mtf_pattern") {
    const htfMs = TF_MS[pb.thesisTf ?? "1H"];
    const htf = closedBars(await liveBars(sym, htfMs, nowMs - 320 * htfMs, nowMs), htfMs, nowMs);
    const thesis = detectThesis(htf.slice(-300), htfMs);
    evaluate = (ltf) => (thesis ? mtfEntry(thesis, ltf, pb.entry ?? "bos", sym, pb.orbMinutes) : null);
  } else if (pb.type === "orb_retest") {
    window = 150;
    evaluate = (b) => evaluateOrbRetest(b, sym, orbParams(pb.orbMinutes));
  } else {
    const ev = evaluatorForPlaybook(pb, sym);
    window = ev.window;
    evaluate = ev.evaluate;
  }
  const bars = await liveBars(sym, tfMs, nowMs - (window + 20) * tfMs * 2, nowMs);
  const closed = closedBars(bars, tfMs, nowMs).slice(-window);
  const idea = evaluate(closed);
  if (!idea || !(idea.stopDistance > 0)) return null;
  return { idea: { ...idea, targetDistance: idea.stopDistance * lane.rr }, closed, tfMs };
}

export async function propLane(id: string): Promise<PropLane | null> {
  const [row] = (await db.select().from(propLanesTable).where(and(eq(propLanesTable.id, id)))) as PropLane[];
  return row ?? null;
}
