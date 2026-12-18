// Alpaca (paper) for the options lab. Keys from the PAPER account, set in
// Railway: ALPACA_API_KEY_ID and ALPACA_API_SECRET_KEY. The lab only ever
// talks to the paper trading host; there is no live switch here.
//
//   Trading (paper): https://paper-api.alpaca.markets
//     GET  /v2/account
//     GET  /v2/options/contracts?underlying_symbols=SPY&expiration_date=…&type=call
//     POST /v2/orders  {symbol (OCC), qty (whole), side, type market|limit, limit_price, time_in_force day}
//     GET  /v2/orders/{id}, GET /v2/positions, DELETE /v2/positions/{symbol}
//   Market data: https://data.alpaca.markets
//     GET /v1beta1/options/snapshots/{underlying}?feed=indicative&expiration_date=…&type=call
//         (latest quote, trade, IV and greeks per contract)
//     GET /v1beta1/options/bars?symbols=…&timeframe=5Min&start=…&end=…  (history since Feb 2024)
//     GET /v2/stocks/bars?symbols=SPY&timeframe=5Min&start=…&end=…&feed=iex

const TRADE = "https://paper-api.alpaca.markets";
const DATA = "https://data.alpaca.markets";

/** A key as pasted into Railway: trimmed, without wrapping quotes, "Key:" labels or stray whitespace. */
export function cleanKey(v: string | undefined): string {
  return (v ?? "").trim().replace(/^(?:key(?:\s*id)?|secret(?:\s*key)?)\s*[:=]\s*/i, "").replace(/^["'`]+|["'`]+$/g, "").replace(/\s+/g, "");
}
const keyId = () => cleanKey(process.env.ALPACA_API_KEY_ID);
const secret = () => cleanKey(process.env.ALPACA_API_SECRET_KEY);

export function alpacaConfigured(): boolean {
  return Boolean(keyId() && secret());
}

/** What's wrong with the keys, without revealing them: shape only. */
export function keyShape(): string {
  const k = keyId();
  const s = secret();
  const kind = k.startsWith("PK") ? "paper key id (PK…)" : k.startsWith("AK") ? "LIVE key id (AK…): the lab needs paper keys" : `key id starting with "${k.slice(0, 1)}"`;
  return `${kind}, ${k.length} chars; secret ${s.length} chars`;
}

/** Options quotes feed: indicative is free; opra needs Alpaca's paid data plan. */
const OPTIONS_FEED = process.env.ALPACA_OPTIONS_FEED === "opra" ? "opra" : "indicative";
const STOCK_FEED = process.env.ALPACA_STOCK_FEED === "sip" ? "sip" : "iex";

export class AlpacaError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

let lastCall = 0;
const MIN_GAP_MS = 320; // ~190 calls/min, under Alpaca's 200/min

async function call<T>(base: string, path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  if (!alpacaConfigured()) throw new AlpacaError(0, "Alpaca isn't set up: add ALPACA_API_KEY_ID and ALPACA_API_SECRET_KEY (paper) in Railway");
  const wait = lastCall + MIN_GAP_MS - Date.now();
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastCall = Date.now();
  const res = await fetch(`${base}${path}`, {
    method: init.method ?? "GET",
    headers: {
      "APCA-API-KEY-ID": keyId(),
      "APCA-API-SECRET-KEY": secret(),
      ...(init.body ? { "content-type": "application/json" } : {}),
    },
    body: init.body ? JSON.stringify(init.body) : undefined,
    signal: AbortSignal.timeout(20_000),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* not JSON */
  }
  if (!res.ok) throw new AlpacaError(res.status, `Alpaca ${res.status} on ${path.split("?")[0]}: ${json?.message ?? text.slice(0, 200)}`);
  return json as T;
}

// ── Contracts and symbols ──────────────────────────────────────────────────

/** OCC symbol: SPY + YYMMDD + C/P + strike × 1000 padded to 8. */
export function occSymbol(underlying: string, expiry: string, type: "call" | "put", strike: number): string {
  const [y, m, d] = expiry.split("-");
  return `${underlying.toUpperCase()}${y!.slice(2)}${m}${d}${type === "call" ? "C" : "P"}${String(Math.round(strike * 1000)).padStart(8, "0")}`;
}

export function parseOcc(sym: string): { underlying: string; expiry: string; type: "call" | "put"; strike: number } | null {
  const m = /^([A-Z]{1,6})(\d{2})(\d{2})(\d{2})([CP])(\d{8})$/.exec(sym);
  if (!m) return null;
  return { underlying: m[1]!, expiry: `20${m[2]}-${m[3]}-${m[4]}`, type: m[5] === "C" ? "call" : "put", strike: Number(m[6]) / 1000 };
}

export interface ChainQuote {
  symbol: string;
  strike: number;
  type: "call" | "put";
  bid: number;
  ask: number;
  mid: number;
  iv: number | null;
  delta: number | null;
  theta: number | null;
  gamma?: number | null;
  vega?: number | null;
  at: number | null;
}

/** Today's (or a given expiry's) chain with quotes and greeks. */
export async function chain(underlying: string, expiry: string, type?: "call" | "put"): Promise<ChainQuote[]> {
  const out: ChainQuote[] = [];
  let token: string | null = null;
  for (let page = 0; page < 6; page++) {
    // No type: calls and puts in one request.
    const q = new URLSearchParams({ feed: OPTIONS_FEED, expiration_date: expiry, limit: "1000", ...(type ? { type } : {}) });
    if (token) q.set("page_token", token);
    const j = await call<{ snapshots?: Record<string, any>; next_page_token?: string | null }>(DATA, `/v1beta1/options/snapshots/${underlying}?${q}`);
    for (const [sym, s] of Object.entries(j.snapshots ?? {})) {
      const p = parseOcc(sym);
      if (!p) continue;
      const bid = Number(s?.latestQuote?.bp) || 0;
      const ask = Number(s?.latestQuote?.ap) || 0;
      out.push({
        symbol: sym,
        strike: p.strike,
        type: p.type,
        bid,
        ask,
        mid: bid > 0 && ask > 0 ? (bid + ask) / 2 : ask || bid,
        iv: Number.isFinite(Number(s?.impliedVolatility)) ? Number(s.impliedVolatility) : null,
        delta: Number.isFinite(Number(s?.greeks?.delta)) ? Number(s.greeks.delta) : null,
        theta: Number.isFinite(Number(s?.greeks?.theta)) ? Number(s.greeks.theta) : null,
        gamma: Number.isFinite(Number(s?.greeks?.gamma)) ? Number(s.greeks.gamma) : null,
        vega: Number.isFinite(Number(s?.greeks?.vega)) ? Number(s.greeks.vega) : null,
        at: s?.latestQuote?.t ? Date.parse(s.latestQuote.t) : null,
      });
    }
    token = j.next_page_token ?? null;
    if (!token) break;
  }
  return out.sort((a, b) => a.strike - b.strike);
}

/**
 * Open interest by strike for one expiry and side (the trading API's contract
 * list carries the latest open interest; the market-data snapshots don't).
 */
export async function openInterest(underlying: string, expiry: string, type: "call" | "put"): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  let token: string | null = null;
  for (let page = 0; page < 5; page++) {
    const q = new URLSearchParams({ underlying_symbols: underlying, expiration_date: expiry, type, limit: "1000", status: "active" });
    if (token) q.set("page_token", token);
    const j = await call<{ option_contracts?: Array<{ strike_price?: string | number; open_interest?: string | number | null }>; next_page_token?: string | null }>(TRADE, `/v2/options/contracts?${q}`);
    for (const c of j.option_contracts ?? []) {
      const k = Number(c.strike_price);
      const oi = Number(c.open_interest);
      if (Number.isFinite(k) && Number.isFinite(oi) && oi > 0) out.set(k, oi);
    }
    token = j.next_page_token ?? null;
    if (!token) break;
  }
  return out;
}

export async function latestQuotes(symbols: string[]): Promise<Record<string, { bid: number; ask: number; at: number }>> {
  if (!symbols.length) return {};
  const j = await call<{ quotes?: Record<string, any> }>(DATA, `/v1beta1/options/quotes/latest?feed=${OPTIONS_FEED}&symbols=${encodeURIComponent(symbols.join(","))}`);
  const out: Record<string, { bid: number; ask: number; at: number }> = {};
  for (const [s, q] of Object.entries(j.quotes ?? {})) out[s] = { bid: Number(q.bp) || 0, ask: Number(q.ap) || 0, at: Date.parse(q.t) || Date.now() };
  return out;
}

export interface AlpacaBar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

const toBar = (b: any): AlpacaBar => ({ t: Date.parse(b.t), o: Number(b.o), h: Number(b.h), l: Number(b.l), c: Number(b.c), v: Number(b.v) || 0 });

/** 5-minute bars for option contracts (history since Feb 2024). */
export async function optionBars(symbols: string[], startIso: string, endIso: string, timeframe: "5Min" | "1Day" = "5Min"): Promise<Record<string, AlpacaBar[]>> {
  const out: Record<string, AlpacaBar[]> = {};
  for (let i = 0; i < symbols.length; i += 100) {
    let token: string | null = null;
    for (let page = 0; page < 20; page++) {
      const q = new URLSearchParams({ symbols: symbols.slice(i, i + 100).join(","), timeframe, start: startIso, end: endIso, limit: "10000" });
      if (token) q.set("page_token", token);
      const j = await call<{ bars?: Record<string, any[]>; next_page_token?: string | null }>(DATA, `/v1beta1/options/bars?${q}`);
      for (const [s, bars] of Object.entries(j.bars ?? {})) (out[s] ??= []).push(...bars.map(toBar));
      token = j.next_page_token ?? null;
      if (!token) break;
    }
  }
  return out;
}

/** 5-minute stock/ETF bars (SPY, QQQ). */
export async function stockBars(symbol: string, startIso: string, endIso: string, timeframe: "5Min" | "1Day" = "5Min"): Promise<AlpacaBar[]> {
  const out: AlpacaBar[] = [];
  let token: string | null = null;
  for (let page = 0; page < 30; page++) {
    const q = new URLSearchParams({ symbols: symbol, timeframe, start: startIso, end: endIso, limit: "10000", feed: STOCK_FEED, adjustment: "raw" });
    if (token) q.set("page_token", token);
    const j = await call<{ bars?: Record<string, any[]>; next_page_token?: string | null }>(DATA, `/v2/stocks/bars?${q}`);
    out.push(...(j.bars?.[symbol] ?? []).map(toBar));
    token = j.next_page_token ?? null;
    if (!token) break;
  }
  return out;
}

/** Last price and today's share volume for many stocks/ETFs at once (100 per request). */
export async function stockSnapshots(symbols: string[]): Promise<Record<string, { price: number; volume: number; prevClose: number; prevVolume: number }>> {
  const out: Record<string, { price: number; volume: number; prevClose: number; prevVolume: number }> = {};
  for (let i = 0; i < symbols.length; i += 100) {
    const q = new URLSearchParams({ symbols: symbols.slice(i, i + 100).join(","), feed: STOCK_FEED });
    const j = await call<Record<string, any>>(DATA, `/v2/stocks/snapshots?${q}`);
    for (const [sym, snap] of Object.entries(j ?? {})) {
      const price = Number(snap?.latestTrade?.p) || Number(snap?.dailyBar?.c) || Number(snap?.prevDailyBar?.c) || 0;
      const volume = Number(snap?.dailyBar?.v) || Number(snap?.prevDailyBar?.v) || 0;
      const prevClose = Number(snap?.prevDailyBar?.c) || 0;
      const prevVolume = Number(snap?.prevDailyBar?.v) || 0;
      if (price > 0) out[sym] = { price, volume, prevClose, prevVolume };
    }
  }
  // Real-time: a fresh streamed trade beats the snapshot's last trade; keep these symbols streaming.
  const { streamPrice, watchAlpaca } = await import("./stream.js");
  watchAlpaca(Object.keys(out));
  for (const [sym, v] of Object.entries(out)) {
    const live = streamPrice(sym);
    if (live) v.price = live.price;
  }
  return out;
}

// ── Paper trading ──────────────────────────────────────────────────────────

export async function account(): Promise<{ equity: number; cash: number; buyingPower: number; optionsLevel: number | null; status: string }> {
  const a = await call<any>(TRADE, "/v2/account");
  return { equity: Number(a.equity), cash: Number(a.cash), buyingPower: Number(a.options_buying_power ?? a.buying_power), optionsLevel: a.options_trading_level ?? null, status: String(a.status) };
}

export interface AlpacaOrder {
  id: string;
  status: string;
  filledAvgPrice: number | null;
  filledQty: number;
  symbol: string;
}
const toOrder = (o: any): AlpacaOrder => ({ id: o.id, status: o.status, filledAvgPrice: o.filled_avg_price !== null && o.filled_avg_price !== undefined ? Number(o.filled_avg_price) : null, filledQty: Number(o.filled_qty) || 0, symbol: o.symbol });

export async function placeOrder(o: { symbol: string; qty: number; side: "buy" | "sell"; limitPrice?: number; clientId?: string }): Promise<AlpacaOrder> {
  const body: Record<string, unknown> = {
    symbol: o.symbol,
    qty: String(Math.max(1, Math.round(o.qty))),
    side: o.side,
    type: o.limitPrice ? "limit" : "market",
    time_in_force: "day",
    ...(o.limitPrice ? { limit_price: o.limitPrice.toFixed(2) } : {}),
    ...(o.clientId ? { client_order_id: o.clientId.slice(0, 48) } : {}),
  };
  return toOrder(await call<any>(TRADE, "/v2/orders", { method: "POST", body }));
}

export async function getOrder(id: string): Promise<AlpacaOrder> {
  return toOrder(await call<any>(TRADE, `/v2/orders/${id}`));
}

export async function cancelOrder(id: string): Promise<void> {
  await call(TRADE, `/v2/orders/${id}`, { method: "DELETE" }).catch(() => undefined);
}

export async function positions(): Promise<Array<{ symbol: string; qty: number; avgEntry: number; current: number | null; unrealizedPl: number | null }>> {
  const p = await call<any[]>(TRADE, "/v2/positions");
  return (p ?? []).map((x) => ({ symbol: x.symbol, qty: Number(x.qty), avgEntry: Number(x.avg_entry_price), current: x.current_price ? Number(x.current_price) : null, unrealizedPl: x.unrealized_pl ? Number(x.unrealized_pl) : null }));
}

/** Market close of a position (whole qty). */
export async function closePosition(symbol: string): Promise<AlpacaOrder> {
  return toOrder(await call<any>(TRADE, `/v2/positions/${encodeURIComponent(symbol)}`, { method: "DELETE" }));
}

/**
 * Cash dividends with an ex-date in [start, end] (YYYY-MM-DD) from Alpaca's corporate-actions
 * data. Empty on any error: the ex-dividend check is best effort.
 */
export async function cashDividends(symbol: string, start: string, end: string): Promise<Array<{ exDate: string; amount: number }>> {
  const q = new URLSearchParams({ symbols: symbol, types: "cash_dividend", start, end, limit: "50" });
  const j = await call<{ corporate_actions?: { cash_dividends?: Array<{ symbol?: string; ex_date?: string; rate?: number | string }> } }>(DATA, `/v1/corporate-actions?${q}`).catch(() => null);
  return (j?.corporate_actions?.cash_dividends ?? [])
    .filter((d) => (!d.symbol || d.symbol === symbol) && typeof d.ex_date === "string" && Number(d.rate) > 0)
    .map((d) => ({ exDate: d.ex_date!, amount: Number(d.rate) }));
}
