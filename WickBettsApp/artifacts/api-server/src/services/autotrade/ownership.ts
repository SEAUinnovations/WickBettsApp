// Who owns an open TradeLocker position: the bot or the owner's own hand.
// Pure (plus a small in-memory cache); ownership.test.ts.
//
// Dec 2026: the position guard used to "match" positions to bot orders by side
// and a 0.5% price window only, with no symbol, no age and no check that the
// order wasn't already matched. Hand trades were taken for bot trades (bot stop,
// trailing, closed at the bot's stop), and unmatched hand trades got a 1% stop
// from the entry that the bot enforced with a market close, including when the
// broker refused that stop because price was already past it.
//
// Now ownership comes from the broker's own records first: the order that
// opened the position (positionId on the order, isOpen = true) carries the
// bot's order id and its "wick-" strategy tag. Price matching is only a
// fallback for a just-placed bot order whose history hasn't landed yet: same
// symbol, same side, placed within the last few minutes, not already claimed.

import type { HistoryOrder } from "./fills.js";

export type Owner = "bot" | "hand" | "unknown";
type Side = "buy" | "sell";

/** Every bot order (own lanes and copy trades) is sent with a strategy tag starting with this. */
export const BOT_TAG_PREFIX = "wick-";

const sideOf = (s: string | null | undefined): Side => (/sell|short/i.test(s ?? "") ? "sell" : "buy");

/**
 * Owner of one position from the account's orders (history plus working orders).
 * bot: its opening order is one the bot sent (order id recorded, or the "wick-" tag).
 * hand: its opening order is known and is neither.
 * unknown: the opening order isn't in the orders given (yet).
 */
export function positionOwner(
  positionId: string,
  orders: HistoryOrder[],
  botOrderIds: ReadonlySet<string>,
): { owner: Owner; openingOrderIds: string[] } {
  const opening = orders.filter((o) => o.positionId === positionId && o.isOpen === true && !/^(cancel|reject)/i.test(o.status));
  if (!opening.length) return { owner: "unknown", openingOrderIds: [] };
  const ids = opening.map((o) => o.id);
  const bot = opening.some((o) => botOrderIds.has(o.id) || (o.strategyId ?? "").toLowerCase().startsWith(BOT_TAG_PREFIX));
  return { owner: bot ? "bot" : "hand", openingOrderIds: ids };
}

export interface BotOrderEvent {
  id?: string;
  brokerOrderId: string | null;
  symbol: string | null;
  side: string | null;
  entryPrice: number | null;
  stopLoss: number | null;
  createdAt: Date;
}

/** How recent a bot order must be to be matched by price (history can lag a fill by a few seconds). */
export const PRICE_MATCH_MAX_AGE_MS = 10 * 60_000;

/**
 * The bot order event behind a position. By the broker's order id when the
 * opening order is known; otherwise (fallback) by price, but only a recent,
 * unclaimed order on the same symbol and side within 0.5% of the fill.
 */
export function matchBotOrder<E extends BotOrderEvent>(
  p: { avgPrice: number; side: string; symbol: string | null },
  events: E[],
  opts: { openingOrderIds?: string[]; claimed?: ReadonlySet<string>; nowMs: number; maxAgeMs?: number },
): E | null {
  const ids = new Set(opts.openingOrderIds ?? []);
  if (ids.size) {
    const byId = events.find((e) => e.brokerOrderId !== null && ids.has(e.brokerOrderId));
    if (byId) return byId;
  }
  if (!p.symbol) return null;
  const side = sideOf(p.side);
  const maxAge = opts.maxAgeMs ?? PRICE_MATCH_MAX_AGE_MS;
  return (
    events.find(
      (e) =>
        e.symbol === p.symbol &&
        sideOf(e.side) === side &&
        e.entryPrice !== null &&
        e.stopLoss !== null &&
        opts.nowMs - e.createdAt.getTime() <= maxAge &&
        !(opts.claimed && opts.claimed.has(eventKey(e))) &&
        Math.abs(e.entryPrice - p.avgPrice) <= Math.abs(p.avgPrice) * 0.005,
    ) ?? null
  );
}

/** Key used to mark a bot order event as matched to a position. */
export function eventKey(e: BotOrderEvent): string {
  return e.brokerOrderId ?? e.id ?? `${e.symbol}|${e.side}|${e.entryPrice}|${e.createdAt.getTime()}`;
}

// ── Hand trades ─────────────────────────────────────────────────────────────

/**
 * What the bot may do with a position opened by hand:
 *   off   – nothing at all (it is only journaled).
 *   alert – tell the owner when it has no broker stop; never touch it.
 *   guard – as alert, then once the grace period passes with still no broker
 *           stop, add a wide safety stop at the broker (from the current price,
 *           so it can't fill on the spot). It never closes the trade, never
 *           moves or replaces a stop the owner set, and never enforces a stop itself.
 */
export type HandMode = "off" | "alert" | "guard";

export function handModeFromEnv(v: string | undefined): HandMode {
  const s = (v ?? "").trim().toLowerCase();
  // Default "alert" (owner, Dec 17): no automatic safety stop on hand trades unless AUTOTRADE_HAND_TRADES=guard.
  return s === "off" || s === "alert" || s === "guard" ? s : "alert";
}

/** Default grace for the owner to set their own stop. AUTOTRADE_HAND_STOP_GRACE_SEC overrides. */
export const HAND_STOP_GRACE_MS = 120_000;

export type HandAction =
  | { kind: "none" }
  | { kind: "wait" }
  | { kind: "alert" }
  | { kind: "set_stop"; stop: number };

/**
 * Next step for a hand trade. hasStop: from the broker (null = unknown, wait for
 * the REST check). price: current close-side price (bid for a long, ask for a short).
 */
export function handTradeAction(x: {
  mode: HandMode;
  hasStop: boolean | null | undefined;
  firstSeenMs: number;
  nowMs: number;
  graceMs?: number;
  side: Side;
  price: number;
  stopPct: number;
  alreadyAlerted: boolean;
  alreadyTried: boolean;
}): HandAction {
  if (x.mode === "off") return { kind: "none" };
  if (x.hasStop === true) return { kind: "none" };
  if (x.hasStop !== false) return { kind: "wait" };
  const graceOver = x.nowMs - x.firstSeenMs >= (x.graceMs ?? HAND_STOP_GRACE_MS);
  if (x.mode === "alert" || !graceOver || x.alreadyTried || !(x.price > 0) || !(x.stopPct > 0)) {
    return x.alreadyAlerted ? { kind: "wait" } : { kind: "alert" };
  }
  const stop = x.side === "buy" ? x.price * (1 - x.stopPct / 100) : x.price * (1 + x.stopPct / 100);
  return { kind: "set_stop", stop };
}

// ── Cache ───────────────────────────────────────────────────────────────────
// Ownership never changes for a position, so it's worked out once and kept
// (also read by copy trading so a mirror close never picks a hand trade).

const owners = new Map<string, Owner>();
const key = (accountId: string, positionId: string) => `${accountId}:${positionId}`;

export function knownOwner(accountId: string, positionId: string): Owner | null {
  return owners.get(key(accountId, positionId)) ?? null;
}
export function rememberOwner(accountId: string, positionId: string, owner: Owner): void {
  if (owner === "unknown") return;
  owners.set(key(accountId, positionId), owner);
}
export function forgetOwner(accountId: string, positionId: string): void {
  owners.delete(key(accountId, positionId));
}
