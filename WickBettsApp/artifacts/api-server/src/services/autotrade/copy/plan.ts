// Copy trading, the pure parts: which accounts can copy which, and whether one
// leader trade is still safe to copy onto a follower right now.
//
// Copying happens in the same process the moment the leader's order is
// accepted, so the usual gap is one broker round trip. The checks here catch
// the cases where that gap (or an outage) would make a copy worse than the
// original: price already moved too far, the stop is already gone, the
// follower would end up hedged against itself, or the copy is a duplicate.

export type CopyKind = "tradelocker" | "prop";
export type Side = "buy" | "sell";

export interface CopyAccount {
  id: string;
  label: string;
  provider: string;
  environment: string;
  propFirm: string | null;
  propPhase: string | null;
}

export interface GroupShape {
  id: string;
  leaderAccountId: string;
  followerIds: string[];
}

/** Hard limits on a copy group. */
export const COPY_LIMITS = {
  /** Followers per group (TradeLocker allows ~60 calls a minute per login; each copy is a few). */
  maxFollowers: 10,
  /** Size multiplier range per follower. */
  minMultiplier: 0.1,
  maxMultiplier: 3,
  /** Skip the copy when the follower's price is this share of 1R away from the leader's entry. */
  maxDriftR: 0.25,
  /** Skip a leader trade older than this (a restart, a slow broker): it's no longer the same trade. */
  maxAgeMs: 20_000,
  /** One follower order may take this long before it's checked instead of retried. */
  orderTimeoutMs: 8_000,
  /** Lucid: funded accounts per household, all plans together; evaluations per household. */
  lucidFundedPerHousehold: 5,
  lucidEvalsPerHousehold: 10,
} as const;

export function kindOf(a: Pick<CopyAccount, "provider" | "propFirm">): CopyKind | null {
  if (a.provider === "tradovate") return a.propFirm ? "prop" : null;
  if (a.provider === "tradelocker") return "tradelocker";
  return null;
}

export const KIND_LABEL: Record<CopyKind, string> = { tradelocker: "GenesisFX", prop: "Lucid prop" };

/**
 * Checks a proposed group. Copying is only between like accounts (GenesisFX with
 * GenesisFX, Lucid with Lucid) in the same environment, an account is in at most
 * one group, and a Lucid group stays inside Lucid's household account limits.
 */
export function validateGroup(
  leader: CopyAccount,
  followers: CopyAccount[],
  others: GroupShape[],
  allProp: CopyAccount[] = [],
): { ok: true; kind: CopyKind } | { ok: false; reason: string } {
  const kind = kindOf(leader);
  if (!kind) return { ok: false, reason: `${leader.label} can't lead: copy trading works between GenesisFX accounts, or between Lucid prop accounts (mark it as Lucid first)` };
  if (!followers.length) return { ok: false, reason: "Pick at least one follower account" };
  if (followers.length > COPY_LIMITS.maxFollowers) return { ok: false, reason: `At most ${COPY_LIMITS.maxFollowers} followers per group` };
  const seen = new Set<string>();
  for (const f of followers) {
    if (f.id === leader.id) return { ok: false, reason: `${f.label} is the leader; it can't follow itself` };
    if (seen.has(f.id)) return { ok: false, reason: `${f.label} is listed twice` };
    seen.add(f.id);
    if (kindOf(f) !== kind) return { ok: false, reason: `${f.label} can't follow a ${KIND_LABEL[kind]} account: copy only between ${KIND_LABEL[kind]} accounts` };
    if (f.environment !== leader.environment) return { ok: false, reason: `${f.label} is ${f.environment.toUpperCase()} and the leader is ${leader.environment.toUpperCase()}: copy only within demo or within live` };
  }
  for (const g of others) {
    if (g.leaderAccountId === leader.id) return { ok: false, reason: `${leader.label} already leads another group` };
    if (g.followerIds.includes(leader.id)) return { ok: false, reason: `${leader.label} follows another group; a follower can't lead` };
    for (const f of followers) {
      if (g.followerIds.includes(f.id)) return { ok: false, reason: `${f.label} already follows another group` };
      if (g.leaderAccountId === f.id) return { ok: false, reason: `${f.label} leads another group; a leader can't follow` };
    }
  }
  if (kind === "prop") {
    // Lucid counts every account the household holds, whether it copies or not.
    const lucid = new Map([...allProp, leader, ...followers].filter((a) => a.propFirm === "lucid").map((a) => [a.id, a]));
    const funded = [...lucid.values()].filter((a) => a.propPhase === "funded").length;
    const evals = [...lucid.values()].filter((a) => a.propPhase !== "funded").length;
    if (funded > COPY_LIMITS.lucidFundedPerHousehold) return { ok: false, reason: `Lucid allows ${COPY_LIMITS.lucidFundedPerHousehold} funded accounts per household; this setup has ${funded}` };
    if (evals > COPY_LIMITS.lucidEvalsPerHousehold) return { ok: false, reason: `Lucid allows ${COPY_LIMITS.lucidEvalsPerHousehold} evaluations per household; this setup has ${evals}` };
  }
  return { ok: true, kind };
}

export function clampMultiplier(m: unknown): number {
  const n = Number(m);
  if (!Number.isFinite(n) || n <= 0) return 1;
  return Math.min(COPY_LIMITS.maxMultiplier, Math.max(COPY_LIMITS.minMultiplier, Math.round(n * 100) / 100));
}

export interface LeaderTrade {
  symbol: string;
  side: Side;
  entry: number;
  stop: number;
  target: number | null;
  /** When the leader's order was accepted (ms). */
  at: number;
}

export interface CopyCheckInput {
  trade: LeaderTrade;
  /** The price the follower would fill at now (ask for a buy, bid for a sell). */
  followerPrice: number;
  nowMs: number;
  /** Sides of the follower's open positions on the same market. */
  followerSides: Side[];
  /** This leader trade was already copied (or tried) on this follower. */
  alreadyCopied: boolean;
}

/** Can this leader trade still be copied onto the follower, at the leader's stop and target? */
export function copyCheck(i: CopyCheckInput): { ok: true; stopDistance: number } | { ok: false; reason: string } {
  const { trade: t } = i;
  if (i.alreadyCopied) return { ok: false, reason: "Already copied (no duplicate orders)" };
  if (i.nowMs - t.at > COPY_LIMITS.maxAgeMs) return { ok: false, reason: `Leader trade is ${Math.round((i.nowMs - t.at) / 1000)}s old (max ${COPY_LIMITS.maxAgeMs / 1000}s): not copied late` };
  const dir = t.side === "buy" ? 1 : -1;
  const r = Math.abs(t.entry - t.stop);
  if (!(r > 0)) return { ok: false, reason: "Leader trade has no stop distance" };
  if (i.followerSides.some((s) => s !== t.side)) return { ok: false, reason: "Follower holds the opposite side on this market: copying would hedge it" };
  if (i.followerSides.some((s) => s === t.side)) return { ok: false, reason: "Follower is already in this market on the same side" };
  if (!(i.followerPrice > 0)) return { ok: false, reason: "No follower price" };
  const stopDistance = dir * (i.followerPrice - t.stop);
  if (stopDistance <= 0) return { ok: false, reason: "Price is already through the leader's stop" };
  if (t.target !== null && dir * (t.target - i.followerPrice) <= 0) return { ok: false, reason: "Price is already past the leader's target" };
  const drift = dir * (i.followerPrice - t.entry);
  if (drift > COPY_LIMITS.maxDriftR * r) {
    return { ok: false, reason: `Price moved ${(drift / r).toFixed(2)}R against the copy since the leader's fill (max ${COPY_LIMITS.maxDriftR}R): skipped instead of chasing` };
  }
  return { ok: true, stopDistance };
}

/** Prop follower risk: the leader's dollar risk scaled by account size and multiplier, inside the follower's own budgets. */
export function propCopyRiskUsd(x: {
  leaderRiskUsd: number;
  leaderSize: number;
  followerSize: number;
  multiplier: number;
  lossBudget: number;
  maxRiskUsd: number | null;
}): number {
  let r = x.leaderRiskUsd * (x.followerSize / Math.max(1, x.leaderSize)) * x.multiplier;
  r = Math.min(r, x.lossBudget / 2);
  if (x.maxRiskUsd) r = Math.min(r, x.maxRiskUsd);
  return Math.max(0, r);
}

/** Within `pct` of each other (for matching a follower's fill to its copy record). */
export function near(a: number, b: number, pct = 0.005): boolean {
  return Math.abs(a - b) <= Math.abs(b) * pct;
}

/** Runs a broker call with a deadline; the caller checks the account instead of retrying blindly. */
export async function withTimeout<T>(p: Promise<T>, ms: number = COPY_LIMITS.orderTimeoutMs): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, rej) => {
        timer = setTimeout(() => rej(Object.assign(new Error(`No answer from the broker in ${ms / 1000}s`), { timeout: true })), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
