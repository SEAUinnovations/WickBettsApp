// Member paper trading, the pure parts: when a proposal expires, whether an
// approved proposal is still safe to fill, and how an open paper position
// walks forward (stop, target, break-even, trailing, time and session exits).
// Tested in paper.test.ts.
//
// Members approve every order (docs/adr/0017-member-strategy-selector.md):
// the runner only proposes; a fill happens on the member's tap.

import { trailStop } from "../autotrade/trailing.js";
import type { Side } from "../autotrade/strategy.js";
import { sessionEndDue, type MemberRules, type Timeframe, TF_MS, type VBar } from "./rules.js";

/** How long a proposal waits for the member: one bar, at least 15 minutes, at most 4 hours. */
export function proposalTtlMs(tf: Timeframe): number {
  return Math.min(Math.max(TF_MS[tf], 15 * 60_000), 4 * 3_600_000);
}

export interface ProposalLike {
  side: Side;
  entry: number;
  stop: number;
  target: number | null;
  expiresAt: Date;
}

/** Most a price may run in the trade's favour before approval (in R) and still be filled. */
export const MAX_CHASE_R = 0.5;

/**
 * At approval: still in time, the stop not already hit, and price not run
 * away (chasing a move that already happened is how a good setup turns bad).
 * The fill keeps the proposal's stop and target distances.
 */
export function approvalCheck(p: ProposalLike, price: number, now: number):
  | { ok: true; fill: number; stop: number; target: number | null }
  | { ok: false; status: "expired" | "stale"; reason: string } {
  if (now > p.expiresAt.getTime()) return { ok: false, status: "expired", reason: "The proposal expired before it was approved" };
  if (!(price > 0)) return { ok: false, status: "stale", reason: "No current price to fill at" };
  const dir = p.side === "buy" ? 1 : -1;
  const risk = Math.abs(p.entry - p.stop);
  if (dir * (price - p.stop) <= 0) return { ok: false, status: "stale", reason: "Price already went through the stop" };
  if (dir * (price - p.entry) > MAX_CHASE_R * risk) {
    return { ok: false, status: "stale", reason: `Price already ran more than ${MAX_CHASE_R}R past the entry; skipped instead of chasing` };
  }
  const stop = price - dir * risk;
  const target = p.target === null ? null : price + (p.target - p.entry);
  return { ok: true, fill: price, stop, target };
}

export interface OpenPosition {
  side: Side;
  fill: number;
  /** The stop at the fill (sets R). */
  initialStop: number;
  target: number | null;
  filledAt: number;
}

export interface WalkResult {
  stop: number;
  best: number;
  barsHeld: number;
  exit: { price: number; reason: "stop" | "trail" | "target" | "time" | "session_end"; at: number } | null;
}

/**
 * Replays the position from its fill over the bars after it. Deterministic,
 * so the runner can re-walk every tick without storing intermediate state.
 * Closed bars trail the stop (like the live bots, once per bar); the forming
 * bar, if given, can only hit the stop or target.
 */
export function walkPosition(pos: OpenPosition, rules: MemberRules, closed: VBar[], forming?: VBar | null): WalkResult {
  const dir = pos.side === "buy" ? 1 : -1;
  const risk = Math.abs(pos.fill - pos.initialStop);
  const tfMs = TF_MS[rules.timeframe];
  const targetDistance = pos.target === null ? null : Math.abs(pos.target - pos.fill);
  let stop = pos.initialStop;
  let best = pos.fill;
  let trailed = false;
  let held = 0;
  const after = closed.filter((b) => b.t >= pos.filledAt);
  const hit = (b: VBar): WalkResult["exit"] => {
    if (dir === 1 ? b.l <= stop : b.h >= stop) return { price: stop, reason: trailed ? "trail" : "stop", at: b.t };
    if (pos.target !== null && (dir === 1 ? b.h >= pos.target : b.l <= pos.target)) return { price: pos.target, reason: "target", at: b.t };
    return null;
  };
  for (const b of after) {
    const x = hit(b);
    if (x) return { stop, best, barsHeld: held, exit: x };
    held++;
    best = dir === 1 ? Math.max(best, b.h) : Math.min(best, b.l);
    const next = trailStop(pos.side, pos.fill, risk, best, stop, targetDistance);
    if (next !== null) {
      stop = next;
      trailed = true;
    }
    if (rules.exits.timeExitBars && held >= rules.exits.timeExitBars) return { stop, best, barsHeld: held, exit: { price: b.c, reason: "time", at: b.t + tfMs } };
    if (sessionEndDue(rules, b.t, tfMs)) return { stop, best, barsHeld: held, exit: { price: b.c, reason: "session_end", at: b.t + tfMs } };
  }
  if (forming && forming.t >= pos.filledAt - tfMs) {
    const x = hit(forming);
    if (x) return { stop, best, barsHeld: held, exit: x };
  }
  return { stop, best, barsHeld: held, exit: null };
}

export function pnlUsd(side: Side, fill: number, exit: number, quantity: number): number {
  const dir = side === "buy" ? 1 : -1;
  return Number(((exit - fill) * dir * quantity).toFixed(2));
}

/** Only bars that have closed by `now`, plus the forming bar separately. */
export function splitClosed(bars: VBar[], tf: Timeframe, now: number): { closed: VBar[]; forming: VBar | null } {
  const ms = TF_MS[tf];
  const closed = bars.filter((b) => b.t + ms <= now);
  const forming = bars.length && bars[bars.length - 1]!.t + ms > now ? bars[bars.length - 1]! : null;
  return { closed, forming };
}
