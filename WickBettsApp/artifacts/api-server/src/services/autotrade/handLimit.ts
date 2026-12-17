// Hand-trade cap (owner, Dec 16: 24 hand trades on NAS100 in one New York session,
// every one a loss). OPTIONAL per account and OFF by default (owner, Dec 17: it was closing
// trades on every account): riskState.handLockout = { on, limit }, set in the account's risk
// settings (POST /accounts/:id/hand-lockout). Each account may open HAND_TRADES_PER_SESSION positions by hand per
// session window (New York / London / Asia, or the gap between them). After that the
// account is locked out for hand trades until the next window: any new position opened
// by hand is closed straight away. Bot lanes are not affected.
//
// Every position counts as a trade, so five positions opened at once use five.
// Counts come from the journal (closed hand trades, including ones found only in the
// broker's history) plus the hand positions seen open, so a restart doesn't reset them.

import { activeSession, sessionWindowStart, SESSION_LABEL, type SessionName } from "./sessions.js";

const envLimit = Number(process.env.AUTOTRADE_HAND_TRADES_PER_SESSION);
export const HAND_TRADES_PER_SESSION = Number.isFinite(envLimit) && envLimit > 0 ? Math.floor(envLimit) : 10;

type Window = { start: number; ids: Set<string>; seeded: boolean };
const byAccount = new Map<string, Window>();

function windowFor(accountId: string, now: Date): Window {
  const start = sessionWindowStart(now).getTime();
  let w = byAccount.get(accountId);
  if (!w || w.start !== start) {
    w = { start, ids: new Set(), seeded: false };
    byAccount.set(accountId, w);
  }
  return w;
}

/** True once this window's count has been loaded from the journal. */
export function handSeeded(accountId: string, now: Date): boolean {
  return windowFor(accountId, now).seeded;
}

/** Loads the journal's hand trades opened in this window (position ids). */
export function seedHandTrades(accountId: string, now: Date, positionIds: string[]): void {
  const w = windowFor(accountId, now);
  for (const id of positionIds) w.ids.add(id);
  w.seeded = true;
}

/** Records a hand position opened in this window. */
export function noteHandTrade(accountId: string, positionId: string, now: Date): void {
  windowFor(accountId, now).ids.add(positionId);
}

/**
 * Whether a newly seen hand position must be closed: the account already used its
 * hand trades this window (not counting this position). Only fresh positions are
 * closed, never one that was already open when the bot started.
 */
export function handLockoutFor(accountId: string, positionId: string, now: Date, fresh: boolean, limit = HAND_TRADES_PER_SESSION): boolean {
  if (!fresh) return false;
  const w = windowFor(accountId, now);
  const others = [...w.ids].filter((id) => id !== positionId).length;
  return others >= limit;
}

/** When the next session window opens (the lockout lifts then). */
export function nextWindowStart(now: Date): Date {
  const cur = activeSession(now);
  const step = 15 * 60_000;
  let t = Math.ceil((now.getTime() + 1) / step) * step;
  for (let k = 0; k < 4 * 24 * 3; k++) {
    if (activeSession(new Date(t)) !== cur) return new Date(t);
    t += step;
  }
  return new Date(t);
}

export type HandLimitStatus = {
  used: number;
  limit: number;
  locked: boolean;
  session: SessionName | null;
  sessionLabel: string;
  windowStart: string;
  unlocksAt: string;
};

/** The account's lockout limit when the owner switched it on, else null (off: the default). */
export function handLockoutLimit(riskState: unknown): number | null {
  const v = riskState && typeof riskState === "object" ? (riskState as { handLockout?: { on?: unknown; limit?: unknown } }).handLockout : undefined;
  if (!v || v.on !== true) return null;
  const n = Number(v.limit);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : HAND_TRADES_PER_SESSION;
}

/** For the account card: hand trades used this window and whether the lockout is on. limit null = lockout off. */
export function handLimitStatus(accountId: string, now = new Date(), limit: number | null = null): HandLimitStatus & { enabled: boolean } {
  const w = windowFor(accountId, now);
  const session = activeSession(now);
  return {
    enabled: limit !== null,
    used: w.ids.size,
    limit: limit ?? HAND_TRADES_PER_SESSION,
    locked: limit !== null && w.ids.size >= limit,
    session,
    sessionLabel: session ? SESSION_LABEL[session] : "between sessions",
    windowStart: new Date(w.start).toISOString(),
    unlocksAt: nextWindowStart(now).toISOString(),
  };
}

/** Broker open time of a TradeLocker position row (ms), when the row carries it. */
export function positionOpenMs(raw: Record<string, unknown>): number | null {
  const v = raw.openDate ?? raw.openTime ?? raw.createdDate;
  const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(n) && n > 1e12 ? n : null;
}

/** For tests. */
export function _resetHandLimit(): void {
  byAccount.clear();
}
