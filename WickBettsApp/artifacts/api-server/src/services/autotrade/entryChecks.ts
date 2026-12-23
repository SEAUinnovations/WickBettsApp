// The entry checks every futures bot runs the same way (Dec 16). They used to be
// copied into the GenesisFX, Tradovate and prop runners, and the copies drifted:
// Tradovate and prop never got the confluence or mixed-lane checks, so a lane
// graded as "mixed" traded there without its mix. One function now, in this order:
//
//   1. aggressive: the lane must still be high-probability (laneQualifies), or, where
//      the bot allows it, a with-trend 1:2+ lane with an edge at starter size (STARTER)
//   2. confluences the lane's backtest proved (and the profile always requires)
//   3. mixed lanes: every confluence in the mix agrees
//   4. never against the 1H trend (4H for 1H / 4H lanes)        htfTrend.ts
//   5. never against a confirmed daily / 4H chart pattern       vision agent
//   6. the setup-edge equation clears the profile's bar          setupScore.ts
//
// Broker-specific steps (market context sizing, spreads, sizing, orders) stay in
// each bot.

import { confluenceGate, mixGate, volumeTags, type ConfluenceStat, type ConfluenceKey, type MixStat, type Tags } from "./confluence.js";
import { candleTag } from "./candles.js";
import { gapTag } from "./gap.js";
import { withProfileSymbol } from "./rangeProfile.js";
import { readAgainstText, readInputFor } from "./vision/chartReadCore.js";
import { liveTrendGate } from "./htfTrendLive.js";
import { laneQualifies, STARTER, starterQualifies, type GateStats, type ProfileSpec } from "./riskProfile.js";
import { activeSession } from "./sessions.js";
import { edgeDecision, COST_R, edgeScore, edgeTags, lanePayoff, learnedWeights, styleForPlaybook, type EdgeRead } from "./setupScore.js";
import type { Bar } from "./strategy.js";
import type { VBar } from "./volume.js";
import { againstText, patternInputFor } from "./vision/visionAgent.js";
import { SMALL_ACCOUNT, smallLaneQualifies, type SmallLaneStats } from "./smallAccount.js";
import { SPRINT, sprintLaneQualifies } from "./sprint.js";

export interface EntryCheckInput {
  /** Canonical market (XAUUSD, NAS100…), for chart patterns. */
  symbol: string;
  side: "buy" | "sell";
  /** Closed bars of the lane's timeframe, oldest first. */
  bars: VBar[];
  tfMs: number;
  nowMs: number;
  /** Cache key for this market's 1H bars, and how to fetch them. */
  trendKey: string;
  fetch1h: (fromMs: number, toMs: number) => Promise<Bar[]>;
  lane: { stage: string; stats: unknown; playbook?: string | null };
  profile: ProfileSpec;
  /** Reward / risk of this trade. */
  rr: number;
  /** The SMA-stack read, where the bot has one (GenesisFX); null = unknown (doesn't block). */
  sma?: boolean | null;
  /** In a trading session; defaults to the session clock. */
  inSession?: boolean;
  /**
   * The bot can size a trade at the broker's minimum lot: a lane that misses the
   * aggressive gate may then still trade at starter size (riskProfile.ts STARTER).
   */
  allowStarter?: boolean;
  /**
   * Demo account (owner, Dec 17): demo is where lanes get tested, so every lane grading
   * switched on trades there; one that misses the aggressive gate trades at starter
   * (minimum) size instead of being blocked, whatever its playbook. Needs allowStarter.
   */
  demoTest?: boolean;
  /**
   * LIVE lane that passed on demo (pipeline.ts liveGate): takes the setups demo took, at the
   * minimum lot when it misses the aggressive gate. Every later check still applies. Needs allowStarter.
   */
  demoProven?: boolean;
  /**
   * Small account mode (smallAccount.ts): replaces aggressive's lane gate with the small-lane
   * test (minimum lot), drops the always-required SMA stack and uses the small edge bar.
   * drought: the previous session had no bot entry (learning lanes and a lower edge bar).
   */
  small?: { drought: boolean } | null;
  /** Sprint risk level (sprint.ts, demo only): sprint setups only, its own edge bar. Wins over small. */
  sprint?: boolean;
}

export type EntryCheck =
  | { ok: false; reason: string }
  | { ok: true; edge: EdgeRead; tags: Tags; notes: { confluence: string; mix: string; trend: string }; starter: boolean; small: boolean; sprint: boolean; edgeScale: number };

export async function entryChecks(x: EntryCheckInput): Promise<EntryCheck> {
  const stats = (x.lane.stats ?? null) as { winRate?: number; confluence?: Partial<Record<ConfluenceKey, ConfluenceStat>>; mix?: MixStat } | null;
  const tags: Tags = withProfileSymbol(x.symbol, () => ({
    ...volumeTags(x.bars, x.side),
    sma: x.sma ?? null,
    session: x.inSession ?? activeSession(new Date(x.nowMs)) !== null,
    candles: candleTag(x.bars, x.side),
    ...edgeTags(x.bars, x.side),
    gap: gapTag(x.bars, x.side, x.symbol),
  }));

  let starter = false;
  const sprint = !!x.sprint;
  const small = !!x.small && !sprint;
  if (sprint) {
    const own = ((x.lane.stats as { ownStage?: string } | null)?.ownStage ?? x.lane.stage) as string;
    const q = sprintLaneQualifies(x.lane.playbook, own, x.lane.stats as never, x.rr);
    if (!q.ok) return { ok: false, reason: `Sprint: ${q.reason}` };
  } else if (small) {
    // The lane's own grade (LIVE's demo-proof rule may have parked it as "learning"; see pipelineRunner).
    const own = ((x.lane.stats as { ownStage?: string } | null)?.ownStage ?? x.lane.stage) as string;
    const q = smallLaneQualifies(own, x.lane.stats as SmallLaneStats | null, x.small!.drought);
    if (!q.ok && !x.demoProven) return { ok: false, reason: `Small account: lane not tradable: ${q.reason}` };
  } else if (x.profile.laneGate) {
    const q = laneQualifies(x.lane.stage as never, x.lane.stats as GateStats | null, x.profile.laneGate);
    if (!q.ok) {
      const asDemo = !!x.demoTest || !!x.demoProven;
      const st = x.allowStarter && asDemo ? ({ ok: true } as const) : x.allowStarter ? starterQualifies(x.lane.playbook, x.lane.stage, x.lane.stats as GateStats | null, x.profile.laneGate.minRecordTrades) : null;
      if (!st?.ok || (!asDemo && x.rr < STARTER.minRR - 1e-9)) {
        const why = st && !st.ok && st.reason !== "not a trend playbook" ? `; no starter size: ${st.reason}` : st?.ok ? `; no starter size: pays ${x.rr.toFixed(2)}R (needs ${STARTER.minRR}R)` : "";
        return { ok: false, reason: `Aggressive takes high-probability lanes only: ${q.reason}${why}` };
      }
      starter = true;
    }
  }
  // Small accounts: only confluences the lane's backtest proved can block (no SMA stack on every timeframe).
  const cg = confluenceGate(stats?.confluence, tags, { minEdgeR: x.profile.confluenceMinEdgeR, alwaysRequire: small || sprint ? [] : x.profile.alwaysRequire });
  if (!cg.ok) return { ok: false, reason: cg.reason };
  const mg = mixGate(stats?.mix, tags);
  if (!mg.ok) return { ok: false, reason: mg.reason };
  const tg = await liveTrendGate(x.trendKey, x.tfMs, x.nowMs, x.side, x.fetch1h);
  if (!tg.ok) return { ok: false, reason: tg.reason };
  const pin = patternInputFor(x.symbol, x.side);
  if (pin.against) return { ok: false, reason: `Chart pattern: ${againstText(pin.against)}` };
  // The AI chart read (vision/chartRead.ts): 80%+ sure the other way blocks; otherwise a part of the edge.
  const ai = readInputFor(x.symbol, x.side, x.nowMs);
  if (ai.against) return { ok: false, reason: `${readAgainstText(ai.against)}: against this ${x.side === "buy" ? "long" : "short"}` };
  const edge = withProfileSymbol(x.symbol, () => edgeScore(x.bars, x.side, { baseWinRate: stats?.winRate ?? null, rr: x.rr, payoffR: lanePayoff(x.lane.stats as Parameters<typeof lanePayoff>[0], x.rr), costR: COST_R, weights: learnedWeights(stats?.confluence), pattern: pin.pattern, aiRead: ai.part, style: styleForPlaybook(x.lane.playbook) }));
  const bar = sprint ? SPRINT.edge : small ? (x.small!.drought ? SMALL_ACCOUNT.droughtEdge : SMALL_ACCOUNT.edge) : starter ? STARTER.edge : x.profile.edge;
  // EV decides; the edge only blocks when clearly against, otherwise it sets the size (edgeScale).
  const eg = edgeDecision(edge, bar);
  if (!eg.ok) return { ok: false, reason: eg.reason };
  return { ok: true, edge, tags, notes: { confluence: cg.note, mix: mg.reason, trend: tg.reason }, starter, small, sprint, edgeScale: eg.scale };
}
