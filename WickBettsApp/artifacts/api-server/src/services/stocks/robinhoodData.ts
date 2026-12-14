// Stock prices, account and orders from the user's own Robinhood connection
// (their broker, so the data is theirs to use; never resold). Parsers accept the
// common field names Robinhood uses, since tool outputs aren't fixed by a spec
// (robinhoodData.test.ts).

import type { Bar } from "../autotrade/strategy.js";
import { callMapped } from "../robinhood/mcpTools.js";

const num = (v: unknown): number | null => {
  const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(n) ? n : null;
};
const pick = (o: Record<string, unknown>, keys: string[]): unknown => {
  const lower = new Map(Object.entries(o).map(([k, v]) => [k.toLowerCase(), v]));
  for (const k of keys) if (lower.has(k)) return lower.get(k);
  return undefined;
};

/** First array (depth-first) whose items are objects passing `test`. */
function findArray(data: unknown, test: (o: Record<string, unknown>) => boolean, depth = 0): Record<string, unknown>[] | null {
  if (depth > 5 || data === null || typeof data !== "object") return null;
  if (Array.isArray(data)) {
    const objs = data.filter((x) => x && typeof x === "object" && !Array.isArray(x)) as Record<string, unknown>[];
    if (objs.length && objs.some(test)) return objs;
    for (const x of data) {
      const hit = findArray(x, test, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  for (const v of Object.values(data as Record<string, unknown>)) {
    const hit = findArray(v, test, depth + 1);
    if (hit) return hit;
  }
  return null;
}

const TIME = ["begins_at", "timestamp", "t", "time", "date", "datetime", "start"];
const OPEN = ["open_price", "open", "o"];
const HIGH = ["high_price", "high", "h"];
const LOW = ["low_price", "low", "l"];
const CLOSE = ["close_price", "close", "c"];

/** OHLC bars from a historicals result, oldest first. */
export function parseBars(data: unknown): Bar[] {
  const rows = findArray(data, (o) => pick(o, CLOSE) !== undefined && pick(o, TIME) !== undefined) ?? [];
  const bars: Bar[] = [];
  for (const r of rows) {
    const tRaw = pick(r, TIME);
    const t = typeof tRaw === "number" ? (tRaw < 1e12 ? tRaw * 1000 : tRaw) : Date.parse(String(tRaw));
    const c = num(pick(r, CLOSE));
    const o = num(pick(r, OPEN)) ?? c;
    const h = num(pick(r, HIGH)) ?? Math.max(o ?? 0, c ?? 0);
    const l = num(pick(r, LOW)) ?? Math.min(o ?? 0, c ?? 0);
    if (!Number.isFinite(t) || c === null || o === null || c <= 0) continue;
    bars.push({ t, o, h, l, c });
  }
  return bars.sort((a, b) => a.t - b.t);
}

export interface Quote {
  symbol: string;
  last: number;
  bid: number | null;
  ask: number | null;
}

/** Quotes by symbol (upper-case). */
export function parseQuotes(data: unknown): Map<string, Quote> {
  const rows = findArray(data, (o) => pick(o, ["symbol", "ticker"]) !== undefined) ?? (data && typeof data === "object" && !Array.isArray(data) ? [data as Record<string, unknown>] : []);
  const out = new Map<string, Quote>();
  for (const r of rows) {
    const symbol = String(pick(r, ["symbol", "ticker"]) ?? "").toUpperCase();
    const bid = num(pick(r, ["bid_price", "bid"]));
    const ask = num(pick(r, ["ask_price", "ask"]));
    const last = num(pick(r, ["last_trade_price", "last_extended_hours_trade_price", "last", "price", "mark_price", "last_price"])) ?? (bid !== null && ask !== null ? (bid + ask) / 2 : null);
    if (symbol && last !== null && last > 0) out.set(symbol, { symbol, last, bid, ask });
  }
  return out;
}

export interface Portfolio {
  buyingPower: number | null;
  totalValue: number | null;
}

/** Buying power and total value from get_portfolio. */
export function parsePortfolio(data: unknown): Portfolio {
  const flat: Record<string, unknown> = {};
  const walk = (o: unknown, depth: number) => {
    if (depth > 4 || !o || typeof o !== "object") return;
    for (const [k, v] of Object.entries(o as Record<string, unknown>)) {
      if (v && typeof v === "object") walk(v, depth + 1);
      else if (!(k.toLowerCase() in flat)) flat[k.toLowerCase()] = v;
    }
  };
  walk(data, 0);
  return {
    buyingPower: num(pick(flat, ["buying_power", "buyingpower", "cash_available_for_trading", "available_cash", "cash"])),
    totalValue: num(pick(flat, ["total_value", "totalvalue", "portfolio_value", "equity", "total_equity", "market_value"])),
  };
}

export interface BrokerPosition {
  symbol: string;
  qty: number;
  avgPrice: number | null;
}

export function parsePositions(data: unknown): BrokerPosition[] {
  const rows = findArray(data, (o) => pick(o, ["symbol", "ticker"]) !== undefined && pick(o, ["quantity", "qty", "shares"]) !== undefined) ?? [];
  return rows
    .map((r) => ({
      symbol: String(pick(r, ["symbol", "ticker"]) ?? "").toUpperCase(),
      qty: num(pick(r, ["quantity", "qty", "shares"])) ?? 0,
      avgPrice: num(pick(r, ["average_buy_price", "average_price", "avg_price", "cost_basis_per_share"])),
    }))
    .filter((p) => p.symbol && p.qty > 0);
}

/** An order id from a place/review result, if any. */
export function parseOrderId(data: unknown): string | null {
  if (!data || typeof data !== "object") return null;
  const o = data as Record<string, unknown>;
  const direct = pick(o, ["id", "order_id", "orderid"]);
  if (typeof direct === "string" && direct) return direct;
  for (const v of Object.values(o)) {
    const nested = parseOrderId(v);
    if (nested) return nested;
  }
  return null;
}

// ── Calls ─────────────────────────────────────────────────────────────────

/** Hourly bars for about three months (Robinhood intervals: 5minute, 10minute, hour, day, week). */
export async function hourlyBars(symbol: string): Promise<Bar[]> {
  return parseBars(await callMapped("get_equity_historicals", { symbol, interval: "hour", span: "3month", bounds: "regular" }));
}

export async function quotes(symbols: string[]): Promise<Map<string, Quote>> {
  if (!symbols.length) return new Map();
  return parseQuotes(await callMapped("get_equity_quotes", { symbol: symbols }));
}

export async function portfolio(): Promise<Portfolio> {
  return parsePortfolio(await callMapped("get_portfolio", {}));
}

export async function brokerPositions(): Promise<BrokerPosition[]> {
  return parsePositions(await callMapped("get_equity_positions", {}));
}

export interface OrderRequest {
  symbol: string;
  side: "buy" | "sell";
  quantity: number;
  limitPrice: number;
}

/** Robinhood's own pre-trade check; throws with its warning when it would reject. */
export async function reviewOrder(o: OrderRequest): Promise<unknown> {
  return callMapped("review_equity_order", { symbol: o.symbol, side: o.side, quantity: o.quantity, type: "limit", limitPrice: o.limitPrice, timeInForce: "gfd" });
}

/** Reviews, then places a limit order. Returns Robinhood's order id when it gives one. */
export async function placeOrder(o: OrderRequest): Promise<{ orderId: string | null; review: unknown; result: unknown }> {
  const review = await reviewOrder(o);
  const result = await callMapped("place_equity_order", { symbol: o.symbol, side: o.side, quantity: o.quantity, type: "limit", limitPrice: o.limitPrice, timeInForce: "gfd" });
  return { orderId: parseOrderId(result), review, result };
}
