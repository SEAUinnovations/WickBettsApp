// OANDA streaming prices (v20 pricing stream): one long-lived HTTP connection
// that pushes every price change for our symbols, with a heartbeat every few
// seconds. Free with the OANDA practice token already in Railway
// (OANDA_API_TOKEN). Feeds livePrices.ts; reconnects on its own.
//
//   GET {stream host}/v3/accounts/{account}/pricing/stream?instruments=…
//   → newline-separated JSON: {"type":"PRICE",…,"bids":[…],"asks":[…]} and
//     {"type":"HEARTBEAT",…}

import { logger } from "../../lib/logger.js";
import { OANDA_INSTRUMENT, oandaConfigured } from "./oanda.js";
import { setLive, touchSource } from "./livePrices.js";

const API_HOSTS = ["https://api-fxpractice.oanda.com", "https://api-fxtrade.oanda.com"];
const SILENCE_MS = 30_000;

const status = { connected: false, host: null as string | null, instruments: [] as string[], polled: [] as string[], lastPriceAt: null as number | null, prices: 0, lastError: null as string | null, reconnects: 0 };
export function oandaStreamStatus() {
  return { ...status };
}

const symbolOf = new Map(Object.entries(OANDA_INSTRUMENT).map(([sym, ins]) => [ins!, sym]));

/** Parses one stream line into (symbol, mid) or null. Pure; exported for tests. */
export function parseStreamLine(line: string): { symbol: string; price: number; at: number } | null {
  if (!line.trim()) return null;
  let j: any;
  try {
    j = JSON.parse(line);
  } catch {
    return null;
  }
  if (j?.type !== "PRICE") return null;
  const sym = symbolOf.get(String(j.instrument));
  const bid = Number(j.bids?.[0]?.price);
  const ask = Number(j.asks?.[0]?.price);
  if (!sym || !(bid > 0) || !(ask > 0)) return null;
  const at = Date.parse(String(j.time)) || Date.now();
  return { symbol: sym, price: (bid + ask) / 2, at };
}

async function getJson(url: string, token: string): Promise<any> {
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`OANDA ${res.status} on ${new URL(url).pathname}`);
  return res.json();
}

/** Finds the token's account and which of our instruments it can price. */
async function discover(token: string): Promise<{ api: string; account: string; instruments: string[] }> {
  let lastErr: unknown = null;
  for (const api of API_HOSTS) {
    try {
      const accts = await getJson(`${api}/v3/accounts`, token);
      const account = String(accts?.accounts?.[0]?.id ?? "");
      if (!account) throw new Error("no OANDA account on this token");
      const list = await getJson(`${api}/v3/accounts/${account}/instruments`, token);
      const offered = new Set<string>((list?.instruments ?? []).map((i: any) => String(i.name)));
      const instruments = [...symbolOf.keys()].filter((i) => offered.has(i));
      // The rest (e.g. indices and metals on a forex-only account) are polled
      // from the candles endpoint, which isn't limited to the account's list.
      startPolling(api, token, [...symbolOf.keys()].filter((i) => !offered.has(i)));
      if (!instruments.length) throw new Error("this OANDA account can't stream any of our instruments (polling them instead)");
      return { api, account, instruments };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

// ── Fallback: near-real-time polling for what the account can't stream ─────

const POLL_MS = Math.max(1_000, Number(process.env.OANDA_POLL_MS) || 3_000);
let polling: ReturnType<typeof setInterval> | null = null;

/** Latest mid from a 5-second candle; pure parser, exported for tests. */
export function parseLatestCandle(json: any): { price: number; at: number } | null {
  const c = (json?.candles ?? []).filter((x: any) => x?.mid?.c).at(-1);
  if (!c) return null;
  const price = Number(c.mid.c);
  return price > 0 ? { price, at: Date.parse(String(c.time)) || Date.now() } : null;
}

function startPolling(api: string, token: string, instruments: string[]): void {
  status.polled = instruments;
  if (polling || !instruments.length) return;
  let busy = false;
  polling = setInterval(() => {
    if (busy) return;
    busy = true;
    void Promise.all(
      instruments.map(async (ins) => {
        try {
          const j = await getJson(`${api}/v3/instruments/${ins}/candles?granularity=S5&count=2&price=M`, token);
          const p = parseLatestCandle(j);
          const sym = symbolOf.get(ins);
          if (p && sym) {
            setLive(sym, p.price, "oanda");
            status.prices++;
            status.lastPriceAt = Date.now();
          }
        } catch {
          /* next poll */
        }
      }),
    ).finally(() => {
      busy = false;
    });
  }, POLL_MS);
  logger.info(`[oanda-stream] polling ${instruments.length} instruments every ${POLL_MS / 1000}s (not streamable on this account)`);
}

let started = false;

export function startOandaStream(): void {
  if (started || !oandaConfigured() || process.env.OANDA_STREAM === "false") return;
  started = true;
  void loop();
}

async function loop(): Promise<void> {
  const token = process.env.OANDA_API_TOKEN!.trim();
  let backoff = 5_000;
  for (;;) {
    try {
      const d = await discover(token);
      status.host = d.api.includes("practice") ? "practice" : "live";
      status.instruments = d.instruments;
      await streamOnce(d, token);
      backoff = 5_000;
    } catch (err) {
      status.lastError = err instanceof Error ? err.message : String(err);
      logger.warn(`[oanda-stream] ${status.lastError}; reconnecting in ${Math.round(backoff / 1000)}s`);
    }
    status.connected = false;
    status.reconnects++;
    await new Promise((r) => setTimeout(r, backoff));
    backoff = Math.min(60_000, backoff * 2);
  }
}

async function streamOnce(d: { api: string; account: string; instruments: string[] }, token: string): Promise<void> {
  const ctl = new AbortController();
  const url = `${d.api.replace("://api-", "://stream-")}/v3/accounts/${d.account}/pricing/stream?instruments=${encodeURIComponent(d.instruments.join(","))}&snapshot=true`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` }, signal: ctl.signal });
  if (!res.ok || !res.body) throw new Error(`OANDA stream ${res.status}`);
  status.connected = true;
  status.lastError = null;
  logger.info(`[oanda-stream] streaming ${d.instruments.length} instruments (${status.host})`);
  let lastData = Date.now();
  const watchdog = setInterval(() => {
    if (Date.now() - lastData > SILENCE_MS) ctl.abort();
  }, 5_000);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      lastData = Date.now();
      buf += dec.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.includes('"HEARTBEAT"')) {
          touchSource("oanda");
          continue;
        }
        const p = parseStreamLine(line);
        if (!p) continue;
        // Freshness is by arrival time; OANDA's own timestamp is kept for the status.
        setLive(p.symbol, p.price, "oanda");
        status.prices++;
        status.lastPriceAt = p.at;
      }
    }
  } finally {
    clearInterval(watchdog);
  }
  throw new Error("OANDA stream ended");
}
