// Bring your own market data (Dec 2026). Exchange data can't be resold, so a member
// who wants live prices subscribes with a data provider themselves and pastes the
// key here; their bots (signals, backtests, exits) and charts read through it.
// Without a key the platform's shared (often delayed) sources are used, as before.
//
// Member symbols use Yahoo's format (AAPL, SPY, BTC-USD, EURUSD=X, ES=F); each
// provider gets its own spelling, and a market it doesn't carry says so plainly.

import type { VBar } from "../autotrade/volume.js";

export type FeedProvider = "twelvedata" | "massive" | "alpaca" | "databento";
export type MarketKind = "stock" | "crypto" | "fx" | "futures" | "index";
export type FeedInterval = "15m" | "60m" | "1d";

export interface ProviderInfo {
  key: FeedProvider;
  name: string;
  covers: MarketKind[];
  /** What the member is buying, in one line. */
  blurb: string;
  signupUrl: string;
  pricingUrl: string;
  /** Where the member finds their key after signing up. */
  keyUrl: string;
  docsUrl: string;
  /** Labels for the credential fields. */
  fields: { key: string; secret?: string };
}

export const PROVIDERS: Record<FeedProvider, ProviderInfo> = {
  twelvedata: {
    key: "twelvedata",
    name: "Twelve Data",
    covers: ["stock", "crypto", "fx", "index"],
    blurb: "Stocks, ETFs, forex, crypto and indices worldwide. Free plan to start; paid plans for real-time US stocks and more calls.",
    signupUrl: "https://twelvedata.com/register",
    pricingUrl: "https://twelvedata.com/pricing",
    keyUrl: "https://twelvedata.com/account/api-keys",
    docsUrl: "https://twelvedata.com/docs",
    fields: { key: "API key" },
  },
  massive: {
    key: "massive",
    name: "Massive (formerly Polygon.io)",
    covers: ["stock", "crypto", "fx"],
    blurb: "US stocks and ETFs from every exchange, plus forex and crypto. The free plan is delayed and allows 5 calls a minute; paid plans are real-time.",
    signupUrl: "https://massive.com/dashboard/signup",
    pricingUrl: "https://massive.com/pricing",
    keyUrl: "https://massive.com/dashboard/keys",
    docsUrl: "https://massive.com/docs",
    fields: { key: "API key" },
  },
  alpaca: {
    key: "alpaca",
    name: "Alpaca",
    covers: ["stock", "crypto"],
    blurb: "US stocks and crypto. Free plan streams the IEX exchange; Algo Trader Plus adds every US exchange (SIP).",
    signupUrl: "https://app.alpaca.markets/signup",
    pricingUrl: "https://alpaca.markets/data",
    keyUrl: "https://app.alpaca.markets/",
    docsUrl: "https://docs.alpaca.markets/docs/about-market-data-api",
    fields: { key: "API key ID", secret: "Secret key" },
  },
  databento: {
    key: "databento",
    name: "Databento",
    covers: ["futures"],
    blurb: "CME futures (ES, NQ, MES, MNQ, GC, CL and more) straight from the exchange. Pay as you go, with free credit to start.",
    signupUrl: "https://databento.com/signup",
    pricingUrl: "https://databento.com/pricing",
    keyUrl: "https://databento.com/portal/keys",
    docsUrl: "https://databento.com/docs",
    fields: { key: "API key" },
  },
};

export interface FeedCreds {
  provider: FeedProvider;
  key: string;
  secret?: string | null;
  /** Alpaca: "sip" or "iex". */
  plan?: string | null;
}

export class FeedError extends Error {
  constructor(message: string, readonly kind: "auth" | "coverage" | "other" = "other") {
    super(message);
    this.name = "FeedError";
  }
}

// ── Symbols ──────────────────────────────────────────────────────────────────

export function marketOf(symbol: string): MarketKind {
  if (/=F$/.test(symbol)) return "futures";
  if (/=X$/.test(symbol)) return "fx";
  if (/^[A-Z0-9]{2,10}-USD[T]?$/.test(symbol)) return "crypto";
  if (symbol.startsWith("^")) return "index";
  return "stock";
}

const INDEX_TD: Record<string, string> = { "^GSPC": "SPX", "^NDX": "NDX", "^DJI": "DJI", "^VIX": "VIX", "^RUT": "RUT" };

/** The provider's spelling of a member (Yahoo-format) symbol, or a coverage error. */
export function providerSymbol(provider: FeedProvider, symbol: string): string {
  const kind = marketOf(symbol);
  const name = PROVIDERS[provider].name;
  if (!PROVIDERS[provider].covers.includes(kind)) throw new FeedError(`${name} doesn't carry ${kind === "fx" ? "forex" : kind} (${symbol})`, "coverage");
  const base = symbol.replace(/-USDT?$/, "").replace(/=X$/, "").replace(/=F$/, "");
  const fx = kind === "fx" ? { a: base.slice(0, 3), b: base.slice(3, 6) } : null;
  switch (provider) {
    case "twelvedata":
      if (kind === "crypto") return `${base}/USD`;
      if (fx) return `${fx.a}/${fx.b}`;
      if (kind === "index") return INDEX_TD[symbol] ?? symbol.slice(1);
      return symbol;
    case "massive":
      if (kind === "crypto") return `X:${base}USD`;
      if (fx) return `C:${fx.a}${fx.b}`;
      return symbol;
    case "alpaca":
      if (kind === "crypto") return `${base}/USD`;
      return symbol;
    case "databento":
      return `${base}.v.0`;
  }
}

// ── Fetching ─────────────────────────────────────────────────────────────────

const DAY = 86_400_000;
const SPAN: Record<FeedInterval, number> = { "15m": 15 * 60_000, "60m": 3_600_000, "1d": DAY };

function check(res: Response, body: string, provider: FeedProvider): void {
  if (res.ok) return;
  const name = PROVIDERS[provider].name;
  if (res.status === 401 || res.status === 403) throw new FeedError(`${name} rejected the key (${res.status}): ${body.slice(0, 140)}`, "auth");
  throw new FeedError(`${name} ${res.status}: ${body.slice(0, 160)}`);
}

async function getJson(url: string, provider: FeedProvider, init: RequestInit = {}): Promise<any> {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
  const text = await res.text();
  check(res, text, provider);
  try {
    return JSON.parse(text);
  } catch {
    throw new FeedError(`${PROVIDERS[provider].name}: unreadable reply`);
  }
}

const num = (x: unknown) => Number(x);
const ok = (b: VBar) => [b.t, b.o, b.h, b.l, b.c].every(Number.isFinite);

/** Parses each provider's reply into bars (oldest first). Exported for tests. */
export const parse = {
  twelvedata(j: any): VBar[] {
    if (j?.status === "error") {
      const msg = String(j.message ?? "error");
      throw new FeedError(`Twelve Data: ${msg}`, /api ?key|apikey/i.test(msg) ? "auth" : /not (available|found)|symbol/i.test(msg) ? "coverage" : "other");
    }
    const vals: any[] = Array.isArray(j?.values) ? j.values : [];
    return vals
      .map((v) => ({ t: Date.parse(`${String(v.datetime).replace(" ", "T")}${String(v.datetime).length > 10 ? "Z" : "T00:00:00Z"}`), o: num(v.open), h: num(v.high), l: num(v.low), c: num(v.close), v: num(v.volume) || 0 }))
      .filter(ok)
      .sort((a, b) => a.t - b.t);
  },
  massive(j: any): VBar[] {
    if (j?.status === "ERROR" || j?.status === "NOT_AUTHORIZED") throw new FeedError(`Massive: ${j.error ?? j.message ?? j.status}`, j.status === "NOT_AUTHORIZED" ? "auth" : "other");
    const rs: any[] = Array.isArray(j?.results) ? j.results : [];
    return rs.map((r) => ({ t: num(r.t), o: num(r.o), h: num(r.h), l: num(r.l), c: num(r.c), v: num(r.v) || 0 })).filter(ok);
  },
  alpaca(rows: any[]): VBar[] {
    return rows.map((r) => ({ t: Date.parse(r.t), o: num(r.o), h: num(r.h), l: num(r.l), c: num(r.c), v: num(r.v) || 0 })).filter(ok);
  },
  databento(text: string): VBar[] {
    const out: VBar[] = [];
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line);
        const ts = r.hd?.ts_event;
        const t = typeof ts === "string" ? Date.parse(ts) : Number(ts) / 1e6;
        const b = { t, o: num(r.open), h: num(r.high), l: num(r.low), c: num(r.close), v: num(r.volume) || 0 };
        if (ok(b)) out.push(b);
      } catch {
        /* skip */
      }
    }
    return out;
  },
};

/** Rolls bars up into `ms` buckets (Databento 1-minute → 15-minute). */
function rollUp(bars: VBar[], ms: number): VBar[] {
  const out: VBar[] = [];
  for (const b of bars) {
    const t = Math.floor(b.t / ms) * ms;
    const cur = out[out.length - 1];
    if (cur && cur.t === t) {
      cur.h = Math.max(cur.h, b.h);
      cur.l = Math.min(cur.l, b.l);
      cur.c = b.c;
      cur.v = (cur.v ?? 0) + (b.v ?? 0);
    } else out.push({ ...b, t });
  }
  return out;
}

/** Bars for a member symbol from the member's own provider, over the last `days`. */
export async function feedBars(c: FeedCreds, symbol: string, interval: FeedInterval, days: number, now = Date.now()): Promise<VBar[]> {
  const sym = providerSymbol(c.provider, symbol);
  const from = now - days * DAY;
  const iso = (ms: number) => new Date(ms).toISOString();
  switch (c.provider) {
    case "twelvedata": {
      const iv = interval === "15m" ? "15min" : interval === "60m" ? "1h" : "1day";
      const q = new URLSearchParams({ symbol: sym, interval: iv, outputsize: "5000", timezone: "UTC", order: "asc", start_date: iso(from).slice(0, 19).replace("T", " "), apikey: c.key });
      return parse.twelvedata(await getJson(`https://api.twelvedata.com/time_series?${q}`, c.provider));
    }
    case "massive": {
      const [mult, span] = interval === "15m" ? [15, "minute"] : interval === "60m" ? [1, "hour"] : [1, "day"];
      const url = `https://api.massive.com/v2/aggs/ticker/${encodeURIComponent(sym)}/range/${mult}/${span}/${from}/${now}?adjusted=true&sort=asc&limit=50000&apiKey=${encodeURIComponent(c.key)}`;
      return parse.massive(await getJson(url, c.provider));
    }
    case "alpaca": {
      const tf = interval === "15m" ? "15Min" : interval === "60m" ? "1Hour" : "1Day";
      const headers = { "APCA-API-KEY-ID": c.key, "APCA-API-SECRET-KEY": c.secret ?? "" };
      const crypto = marketOf(symbol) === "crypto";
      const rows: any[] = [];
      let token: string | null = null;
      for (let page = 0; page < 10; page++) {
        const q = new URLSearchParams({ timeframe: tf, start: iso(from), limit: "10000", ...(token ? { page_token: token } : {}) });
        if (crypto) q.set("symbols", sym);
        else {
          q.set("adjustment", "split");
          q.set("feed", c.plan === "sip" ? "sip" : "iex");
        }
        const url = crypto ? `https://data.alpaca.markets/v1beta3/crypto/us/bars?${q}` : `https://data.alpaca.markets/v2/stocks/${encodeURIComponent(sym)}/bars?${q}`;
        const j = await getJson(url, c.provider, { headers });
        rows.push(...(crypto ? j?.bars?.[sym] ?? [] : j?.bars ?? []));
        token = j?.next_page_token ?? null;
        if (!token) break;
      }
      return parse.alpaca(rows);
    }
    case "databento": {
      // 15m comes from 1-minute bars; keep that request to 30 days.
      const schema = interval === "1d" ? "ohlcv-1d" : interval === "60m" ? "ohlcv-1h" : "ohlcv-1m";
      const start = interval === "15m" ? Math.max(from, now - 30 * DAY) : from;
      const form = new URLSearchParams({ dataset: "GLBX.MDP3", symbols: sym, stype_in: "continuous", schema, start: iso(start), end: iso(now), encoding: "json", pretty_px: "true", pretty_ts: "true" });
      const res = await fetch("https://hist.databento.com/v0/timeseries.get_range", {
        method: "POST",
        headers: { Authorization: `Basic ${Buffer.from(`${c.key}:`).toString("base64")}`, "content-type": "application/x-www-form-urlencoded" },
        body: form,
        signal: AbortSignal.timeout(30_000),
      });
      const text = await res.text();
      // Asking past what's available yet: retry once ending where it says data stops.
      if (res.status === 422) {
        const m = /available.*?(\d{4}-\d{2}-\d{2}T[\d:.]+Z?)/i.exec(text);
        if (m && Date.parse(m[1]) > start) return feedBars(c, symbol, interval, days, Date.parse(m[1]));
      }
      check(res, text, c.provider);
      const bars = parse.databento(text);
      return interval === "15m" ? rollUp(bars, SPAN["15m"]) : bars;
    }
  }
}

/**
 * Checks a key with a small request. Alpaca: also finds out whether the plan
 * includes every US exchange (SIP) or IEX only. Returns what to store.
 */
export async function verifyFeed(c: FeedCreds): Promise<{ plan: string | null; sample: string }> {
  const probe: Record<FeedProvider, string> = { twelvedata: "AAPL", massive: "AAPL", alpaca: "AAPL", databento: "ES=F" };
  const symbol = probe[c.provider];
  let plan: string | null = null;
  if (c.provider === "alpaca") {
    try {
      await feedBars({ ...c, plan: "sip" }, symbol, "15m", 2);
      plan = "sip";
    } catch (err) {
      if (err instanceof FeedError && err.kind === "auth" && /subscription|permit|sip/i.test(err.message)) plan = "iex";
      else if (err instanceof FeedError && err.kind !== "auth") plan = "iex";
      else throw err;
    }
  }
  const bars = await feedBars({ ...c, plan }, symbol, "1d", 10);
  if (!bars.length) throw new FeedError(`${PROVIDERS[c.provider].name} answered but returned no ${symbol} bars`);
  const last = bars[bars.length - 1]!;
  return { plan, sample: `${symbol} ${last.c} (${new Date(last.t).toISOString().slice(0, 10)})` };
}
