// Trade tape: every trade we've seen on watched tokens (from PumpPortal's live
// stream), kept for 45 minutes. Gives open positions a price within a second
// or two, and gives entries what DexScreener can't: 1-minute candles, distinct
// buyers, bundled launch buys and whether the dev has sold. Pure functions
// below are tested in tape.test.ts.

import type { TokenTrade } from "./pumpportal.js";

export interface Candle { t: number; o: number; h: number; l: number; c: number; buys: number; sells: number }

const KEEP_MS = 45 * 60_000;
const tapes = new Map<string, TokenTrade[]>();
/** Creator and creation time per token, from the new-token stream. */
const origin = new Map<string, { creator: string | null; at: number }>();

export function recordTrade(t: TokenTrade): void {
  const list = tapes.get(t.mint) ?? [];
  list.push(t);
  const cut = t.at - KEEP_MS;
  while (list.length && list[0]!.at < cut) list.shift();
  if (list.length > 4000) list.splice(0, list.length - 4000);
  tapes.set(t.mint, list);
}

export function recordOrigin(mint: string, creator: string | null, at: number): void {
  origin.set(mint, { creator, at });
  if (origin.size > 20_000) origin.delete(origin.keys().next().value!);
}

export function tradesOf(mint: string): TokenTrade[] {
  return tapes.get(mint) ?? [];
}

export function originOf(mint: string): { creator: string | null; at: number } | null {
  return origin.get(mint) ?? null;
}

export function forget(mint: string): void {
  tapes.delete(mint);
}

/** Latest trade price if it's fresh enough. */
export function streamPrice(mint: string, now = Date.now(), maxAgeMs = 20_000): number | null {
  const list = tapes.get(mint);
  const last = list?.[list.length - 1];
  return last && now - last.at <= maxAgeMs ? last.price : null;
}

/** Highest price traded since a time (catches spikes between checks). */
export function highSince(mint: string, since: number): number | null {
  const list = tapes.get(mint);
  if (!list) return null;
  let hi: number | null = null;
  for (const t of list) if (t.at >= since && (hi === null || t.price > hi)) hi = t.price;
  return hi;
}

// ── Pure ─────────────────────────────────────────────────────────────────

/** 1-minute candles from trades (oldest first). */
export function candlesFrom(trades: TokenTrade[], bucketMs = 60_000): Candle[] {
  const out: Candle[] = [];
  for (const t of trades) {
    const k = Math.floor(t.at / bucketMs) * bucketMs;
    const last = out[out.length - 1];
    if (last && last.t === k) {
      last.h = Math.max(last.h, t.price);
      last.l = Math.min(last.l, t.price);
      last.c = t.price;
      if (t.side === "buy") last.buys++;
      else last.sells++;
    } else {
      out.push({ t: k, o: last ? last.c : t.price, h: t.price, l: t.price, c: t.price, buys: t.side === "buy" ? 1 : 0, sells: t.side === "sell" ? 1 : 0 });
    }
  }
  return out;
}

/** Distinct buying wallets since a time. */
export function uniqueBuyers(trades: TokenTrade[], since: number): number {
  return new Set(trades.filter((t) => t.side === "buy" && t.at >= since && t.trader).map((t) => t.trader)).size;
}

/** Share of supply (1B tokens) bought by wallets other than the creator in the first few seconds: a bundled launch. */
export function bundleShare(trades: TokenTrade[], createdAt: number, creator: string | null, windowMs = 4_000, supply = 1_000_000_000): number {
  const early = trades.filter((t) => t.side === "buy" && t.at - createdAt <= windowMs && t.trader !== creator);
  return early.reduce((a, t) => a + t.tokens, 0) / supply;
}

/** Has the creator sold any tokens? */
export function devSold(trades: TokenTrade[], creator: string | null): boolean {
  return !!creator && trades.some((t) => t.side === "sell" && t.trader === creator);
}
