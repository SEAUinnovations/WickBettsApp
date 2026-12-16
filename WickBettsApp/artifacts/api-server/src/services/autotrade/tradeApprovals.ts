// Human check for LIVE trades the bot isn't sure about (owner, Dec 16).
//
// A lane can be proven (active) with a low win rate: the owner's own setups win
// 23–44% of the time and still make money, because the winners are bigger. The
// equation (price action + order flow + volume + chart patterns + market context)
// may say the trade is worth taking, but a low win rate means most single trades
// lose. So on LIVE, a proven lane whose win rate is under HUMAN_CHECK.maxWinRate
// doesn't place the order itself: it asks. You get a notification and an
// Approve / Skip card; the order goes in only on Approve, after a fresh price check.
// No answer before it expires = skipped (never placed on its own). Demo just takes
// the trade: that's where testing and learning happen.
//
// Pending requests live in memory (a restart drops them, which skips them).

import { randomUUID } from "node:crypto";
import { logger } from "../../lib/logger.js";

export const HUMAN_CHECK = {
  /** Proven lanes winning less often than this ask before a LIVE entry. */
  maxWinRate: 0.4,
  /** A request lasts at least this long… */
  minWaitMs: 10 * 60_000,
  /** …or one bar of the lane's timeframe, capped here. */
  maxWaitMs: 30 * 60_000,
  /** On Approve, price may have moved at most this share of the stop distance from the planned entry. */
  maxDriftOfStop: 0.3,
} as const;

export type ApprovalStatus = "pending" | "placed" | "skipped" | "expired" | "failed";

export interface PendingTrade {
  id: string;
  bot: "genesisfx" | "tradovate";
  accountId: string;
  accountLabel: string;
  symbol: string;
  side: "buy" | "sell";
  size: number;
  entry: number;
  stop: number;
  target: number;
  riskAmount: number;
  currency: string;
  lane: string;
  laneWinRate: number;
  laneAvgR: number | null;
  /** The equation's read: win odds and expected value in R. */
  edgeP: number | null;
  edgeEv: number | null;
  why: string;
  createdAt: number;
  expiresAt: number;
  status: ApprovalStatus;
  result?: string;
  /** A chart snapshot is attached (GET /approvals/:id/chart). */
  hasChart: boolean;
}

interface Entry {
  trade: PendingTrade;
  /** Base64 PNG of the chart when the bot asked (approvalChart.ts). */
  chart: string | null;
  /** Places the order now (re-checks price inside); resolves with a note, throws on failure. */
  place: () => Promise<string>;
}

const entries = new Map<string, Entry>();

/**
 * Who gets asked. The runner plugs in the admin push / email (approvalNotifier.ts);
 * member accounts will plug in the member's own notification the same way.
 */
let notifier: (t: PendingTrade, key: string) => void = () => {};
export function setApprovalNotifier(fn: (t: PendingTrade, key: string) => void): void {
  notifier = fn;
}
/** One request per lane signal (lane id + bar time). */
const byKey = new Map<string, string>();

/** Should this LIVE entry ask a human first? */
export function needsHuman(live: boolean, laneWinRate: number | null | undefined): boolean {
  return live && laneWinRate !== null && laneWinRate !== undefined && laneWinRate < HUMAN_CHECK.maxWinRate;
}

export function waitFor(tfMs: number): number {
  return Math.min(HUMAN_CHECK.maxWaitMs, Math.max(HUMAN_CHECK.minWaitMs, tfMs));
}

/** Price check on Approve: still near the planned entry, and still on the right side of the stop and target. */
export function staleReason(t: Pick<PendingTrade, "side" | "entry" | "stop" | "target">, price: number): string | null {
  const stopDist = Math.abs(t.entry - t.stop);
  const drift = Math.abs(price - t.entry);
  if (t.side === "buy" ? price <= t.stop || price >= t.target : price >= t.stop || price <= t.target) return `price ${price} is already past the ${t.side === "buy" ? (price <= t.stop ? "stop" : "target") : price >= t.stop ? "stop" : "target"}`;
  if (drift > HUMAN_CHECK.maxDriftOfStop * stopDist) return `price moved ${drift.toFixed(5).replace(/0+$/, "")} from the planned ${t.entry} (more than ${Math.round(HUMAN_CHECK.maxDriftOfStop * 100)}% of the stop distance)`;
  return null;
}

function sweep(now = Date.now()): void {
  for (const e of entries.values()) {
    if (e.trade.status === "pending" && now >= e.trade.expiresAt) {
      e.trade.status = "expired";
      e.trade.result = "No answer in time: skipped";
    }
  }
  // Keep the last day.
  for (const [id, e] of entries) if (now - e.trade.createdAt > 86_400_000) entries.delete(id);
}

/** Asks for approval; returns the request, or null when this signal already has one. */
export function requestApproval(key: string, trade: Omit<PendingTrade, "id" | "createdAt" | "status" | "hasChart">, place: Entry["place"], chart: string | null = null): PendingTrade | null {
  sweep();
  const prev = byKey.get(key);
  if (prev && entries.has(prev)) return null;
  const t: PendingTrade = { ...trade, id: randomUUID(), createdAt: Date.now(), status: "pending", hasChart: !!chart };
  entries.set(t.id, { trade: t, place, chart });
  byKey.set(key, t.id);
  if (byKey.size > 500) byKey.delete(byKey.keys().next().value!);
  try {
    notifier(t, key);
  } catch (err) {
    logger.warn(`[approvals] notify: ${err instanceof Error ? err.message : String(err)}`);
  }
  logger.info(`[approvals] ${t.accountLabel}: ${t.side} ${t.symbol} waits for approval (${t.lane}, ${Math.round(t.laneWinRate * 100)}% wins)`);
  return t;
}

/**
 * After a restart: requests that were waiting are gone (their "place" step lived in
 * memory), so they're skipped. Shown as such instead of vanishing (from the event log).
 */
export function addDroppedByRestart(rows: Array<Omit<PendingTrade, "status" | "result" | "hasChart">>): number {
  let n = 0;
  for (const r of rows) {
    if (entries.has(r.id)) continue;
    entries.set(r.id, { trade: { ...r, status: "expired", result: "Server restarted before you answered: skipped", hasChart: false }, place: async () => { throw new Error("gone"); }, chart: null });
    n++;
  }
  return n;
}

/** The chart snapshot for a request (base64 PNG), or null. */
export function approvalChartFor(id: string): string | null {
  return entries.get(id)?.chart ?? null;
}

export function listApprovals(): PendingTrade[] {
  sweep();
  return [...entries.values()].map((e) => e.trade).sort((a, b) => b.createdAt - a.createdAt);
}

export async function approveTrade(id: string): Promise<PendingTrade> {
  sweep();
  const e = entries.get(id);
  if (!e) throw new Error("That request is gone (expired or the server restarted)");
  if (e.trade.status !== "pending") throw new Error(`Already ${e.trade.status}`);
  e.trade.status = "placed"; // claim it before the async call so a double tap can't place twice
  try {
    e.trade.result = await e.place();
  } catch (err) {
    e.trade.status = "failed";
    e.trade.result = err instanceof Error ? err.message : String(err);
  }
  return e.trade;
}

export function skipTrade(id: string): PendingTrade {
  sweep();
  const e = entries.get(id);
  if (!e) throw new Error("That request is gone (expired or the server restarted)");
  if (e.trade.status === "pending") {
    e.trade.status = "skipped";
    e.trade.result = "Skipped by you";
  }
  return e.trade;
}

/** Tests only. */
export function _resetApprovals(): void {
  entries.clear();
  byKey.clear();
}
