// Alpaca real-time market data over WebSocket (stream.test.ts covers the pure parts).
//
//   stocks / ETFs  wss://stream.data.alpaca.markets/v2/{feed}
//                  feed = ALPACA_STOCK_FEED: "sip" (all US exchanges, needs
//                  Alpaca's paid market data plan, ~$99/mo) or "iex" (free,
//                  IEX only, up to 30 symbols)
//   crypto         wss://stream.data.alpaca.markets/v1beta3/crypto/us
//
// OWNER'S OWN TRADING ONLY. Alpaca's market data is licensed to the account
// holder; passing it on to members (showing it, or selling access) is
// redistribution, which we don't do. So this feeds only the admin's own bots
// (the options lab's stock snapshots) and is never wired into anything a member
// sees. Members get real-time prices only through their own broker connection.
//
// Off unless ALPACA_STREAM=true. Uses the same ALPACA_API_KEY_ID /
// ALPACA_API_SECRET_KEY as the rest of the Alpaca code.

import { logger } from "../../lib/logger.js";
import { alpacaConfigured, cleanKey } from "./client.js";

export type StreamKind = "stocks" | "crypto";

export interface LivePrice {
  price: number;
  bid: number | null;
  ask: number | null;
  at: number;
  kind: StreamKind;
}

/** A price older than this isn't "live" (the poll takes over). */
export const STREAM_MAX_AGE_MS = 15_000;
const IEX_SYMBOL_LIMIT = 30;

// ── Pure helpers ──────────────────────────────────────────────────────────

/** Our symbol → Alpaca's: "BTC-USD" / "BTCUSD" → "BTC/USD" (crypto); stocks unchanged. null = not on Alpaca (futures, FX, indices). */
export function toAlpacaSymbol(sym: string): { kind: StreamKind; symbol: string } | null {
  const s = sym.trim().toUpperCase();
  if (!s || s.includes("=") || s.startsWith("^")) return null; // Yahoo futures (ES=F), FX (EURUSD=X), indices (^GSPC)
  const crypto = /^([A-Z0-9]{2,10})[-/]?(USD|USDT|USDC)$/.exec(s);
  if (crypto && /^(BTC|ETH|SOL|DOGE|LTC|BCH|AVAX|LINK|DOT|UNI|AAVE|XRP|SHIB|MATIC|ADA|XTZ|BAT|CRV|GRT|MKR|SUSHI|YFI|PEPE|TRUMP)$/.test(crypto[1]!)) {
    return { kind: "crypto", symbol: `${crypto[1]}/${crypto[2]}` };
  }
  // FX and metal pairs (EURUSD, XAUUSD) look like tickers but aren't on Alpaca.
  if (/^(XAU|XAG|XPT|EUR|GBP|USD|JPY|AUD|NZD|CAD|CHF)(XAU|XAG|EUR|GBP|USD|JPY|AUD|NZD|CAD|CHF)$/.test(s)) return null;
  if (/^[A-Z][A-Z.]{0,6}$/.test(s)) return { kind: "stocks", symbol: s };
  return null;
}

export type StreamMessage =
  | { type: "trade"; symbol: string; price: number; at: number }
  | { type: "quote"; symbol: string; bid: number; ask: number; at: number }
  | { type: "authenticated" }
  | { type: "error"; code: number | null; message: string }
  | { type: "other" };

/** One frame from Alpaca (a JSON array of messages) → our messages. */
export function parseStreamFrame(text: string): StreamMessage[] {
  let arr: unknown;
  try {
    arr = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(arr)) return [];
  return arr.map((m: any): StreamMessage => {
    const at = m?.t ? Date.parse(m.t) || Date.now() : Date.now();
    if (m?.T === "t" && typeof m.S === "string" && Number(m.p) > 0) return { type: "trade", symbol: m.S, price: Number(m.p), at };
    if (m?.T === "q" && typeof m.S === "string" && Number(m.bp) > 0 && Number(m.ap) > 0) return { type: "quote", symbol: m.S, bid: Number(m.bp), ask: Number(m.ap), at };
    if (m?.T === "success" && m.msg === "authenticated") return { type: "authenticated" };
    if (m?.T === "error") return { type: "error", code: typeof m.code === "number" ? m.code : null, message: String(m.msg ?? "error") };
    return { type: "other" };
  });
}

/** Plain-English reason for an Alpaca stream error code. */
export function explainStreamError(code: number | null, message: string, feed: string): string {
  if (code === 402 || code === 401) return `Alpaca rejected the keys (${message}). Check ALPACA_API_KEY_ID / ALPACA_API_SECRET_KEY.`;
  if (code === 409) return feed === "sip" ? `The SIP feed needs Alpaca's paid market data plan (${message}). Subscribe, or set ALPACA_STOCK_FEED=iex.` : message;
  if (code === 405) return `Too many symbols for this feed (${message}).`;
  if (code === 406) return `Another connection is using these keys (${message}): Alpaca allows one stream per key.`;
  return message;
}

// ── The stream ────────────────────────────────────────────────────────────

const prices = new Map<string, LivePrice>();

/** Freshest streamed price for one of our symbols (null when not live). */
export function streamPrice(sym: string, maxAgeMs = STREAM_MAX_AGE_MS, now = Date.now()): LivePrice | null {
  const a = toAlpacaSymbol(sym);
  if (!a) return null;
  const p = prices.get(a.symbol);
  return p && now - p.at <= maxAgeMs ? p : null;
}

class AlpacaSocket {
  private ws: WebSocket | null = null;
  private retry = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  readonly symbols = new Set<string>();
  authenticated = false;
  connectedAt: number | null = null;
  lastMessageAt: number | null = null;
  lastError: string | null = null;
  messages = 0;

  constructor(readonly kind: StreamKind, readonly url: string, readonly feed: string) {}

  start(): void {
    if (this.ws || this.timer) return;
    this.open();
  }

  watch(symbols: string[]): void {
    const fresh: string[] = [];
    for (const s of symbols) {
      if (this.symbols.has(s)) continue;
      if (this.kind === "stocks" && this.feed === "iex" && this.symbols.size >= IEX_SYMBOL_LIMIT) break;
      this.symbols.add(s);
      fresh.push(s);
    }
    if (fresh.length && this.authenticated) this.subscribe(fresh);
  }

  private subscribe(list: string[]): void {
    this.ws?.send(JSON.stringify({ action: "subscribe", trades: list, quotes: list }));
  }

  private open(): void {
    let ws: WebSocket;
    try {
      ws = new WebSocket(this.url);
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.reconnect();
      return;
    }
    this.ws = ws;
    ws.addEventListener("open", () => {
      this.connectedAt = Date.now();
      ws.send(JSON.stringify({ action: "auth", key: cleanKey(process.env.ALPACA_API_KEY_ID), secret: cleanKey(process.env.ALPACA_API_SECRET_KEY) }));
    });
    ws.addEventListener("message", (ev: MessageEvent) => {
      this.lastMessageAt = Date.now();
      const text = typeof ev.data === "string" ? ev.data : "";
      for (const m of parseStreamFrame(text)) {
        if (m.type === "authenticated") {
          this.authenticated = true;
          this.retry = 0;
          this.lastError = null;
          if (this.symbols.size) this.subscribe([...this.symbols]);
          logger.info(`[alpaca] ${this.kind} stream live (${this.feed}), ${this.symbols.size} symbols`);
        } else if (m.type === "trade") {
          this.messages++;
          const prev = prices.get(m.symbol);
          prices.set(m.symbol, { price: m.price, bid: prev?.bid ?? null, ask: prev?.ask ?? null, at: m.at, kind: this.kind });
        } else if (m.type === "quote") {
          this.messages++;
          const prev = prices.get(m.symbol);
          const mid = (m.bid + m.ask) / 2;
          // A quote updates bid/ask; the price stays the last trade unless there's none yet or it's stale.
          const price = prev && m.at - prev.at < 60_000 ? prev.price : mid;
          prices.set(m.symbol, { price, bid: m.bid, ask: m.ask, at: m.at, kind: this.kind });
        } else if (m.type === "error") {
          this.lastError = explainStreamError(m.code, m.message, this.feed);
          logger.warn(`[alpaca] ${this.kind} stream: ${this.lastError}`);
        }
      }
    });
    ws.addEventListener("close", () => {
      this.ws = null;
      this.authenticated = false;
      this.reconnect();
    });
    ws.addEventListener("error", () => {
      this.lastError ??= "connection error";
    });
  }

  private reconnect(): void {
    if (this.timer) return;
    const delay = Math.min(60_000, 1_000 * 2 ** Math.min(this.retry++, 6));
    this.timer = setTimeout(() => {
      this.timer = null;
      this.open();
    }, delay);
  }

  status() {
    return {
      kind: this.kind,
      feed: this.feed,
      live: this.authenticated && !!this.lastMessageAt && Date.now() - this.lastMessageAt < 120_000,
      symbols: this.symbols.size,
      messages: this.messages,
      lastMessageAt: this.lastMessageAt,
      error: this.lastError,
    };
  }
}

const stockFeed = process.env.ALPACA_STOCK_FEED === "sip" ? "sip" : "iex";
const sockets: Record<StreamKind, AlpacaSocket> = {
  stocks: new AlpacaSocket("stocks", `wss://stream.data.alpaca.markets/v2/${stockFeed}`, stockFeed),
  crypto: new AlpacaSocket("crypto", "wss://stream.data.alpaca.markets/v1beta3/crypto/us", "crypto"),
};

export function alpacaStreamEnabled(): boolean {
  return alpacaConfigured() && process.env.ALPACA_STREAM === "true";
}

/** Adds symbols (ours, e.g. "AAPL", "BTC-USD") to the live stream; opens it on first use. */
export function watchAlpaca(symbols: string[]): void {
  if (!alpacaStreamEnabled()) return;
  const by: Record<StreamKind, string[]> = { stocks: [], crypto: [] };
  for (const s of symbols) {
    const a = toAlpacaSymbol(s);
    if (a) by[a.kind].push(a.symbol);
  }
  for (const kind of ["stocks", "crypto"] as const) {
    if (!by[kind].length) continue;
    sockets[kind].watch(by[kind]);
    sockets[kind].start();
  }
}

/** For the admin status line and the app. */
export function alpacaStreamStatus() {
  return { enabled: alpacaStreamEnabled(), stocks: sockets.stocks.status(), crypto: sockets.crypto.status() };
}

/** Starts the stream with a base list (index ETFs and majors) so it's warm before anyone asks. */
export function startAlpacaStream(base: string[] = ["SPY", "QQQ", "IWM", "DIA", "BTC-USD", "ETH-USD", "SOL-USD"]): void {
  if (!alpacaStreamEnabled()) {
    logger.info("[alpaca] live stream off (set ALPACA_STREAM=true to use it for the owner's own bots)");
    return;
  }
  watchAlpaca(base);
}
