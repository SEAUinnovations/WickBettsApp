// Databento: real-time CME futures bars for the Tradovate bot.
//
// Live: the Raw API (plain TCP, glbx-mdp3.lsg.databento.com:13000).
//   1. gateway sends a greeting line and "cram=<challenge>"
//   2. we answer "auth=<sha256hex(challenge|key)>-<last 5 of key>|dataset=GLBX.MDP3|encoding=json|..."
//   3. gateway answers "success=1|session_id=…"
//   4. we subscribe "schema=ohlcv-1m|stype_in=continuous|symbols=MNQ.v.0,…|start=0" (start=0 replays
//      the last 24 h, so history is there immediately) and send "start_session"
//   5. then one JSON record per line: symbol mappings (rtype 22), 1-minute bars (rtype 33),
//      errors (21) and system/heartbeat messages (23).
// The key never crosses the network (challenge-response).
//
// Older history (higher timeframes) comes from the Historical HTTP API
// (hist.databento.com, basic auth with the key), which serves delayed intraday
// data; the live session fills the most recent 24 h.

import { setLive } from "./livePrices.js";
import net from "node:net";
import { createHash } from "node:crypto";
import { logger } from "../../lib/logger.js";
import type { Bar } from "./strategy.js";
import type { CanonSymbol } from "./symbols.js";

export type VBar = Bar & { v?: number };

/** Our symbols → CME micro futures roots (Databento continuous by volume: ROOT.v.0). */
export const FUTURES_ROOT: Partial<Record<CanonSymbol, { root: string; label: string; pointValue: number; tick: number }>> = {
  NAS100: { root: "MNQ", label: "Micro E-mini Nasdaq-100", pointValue: 2, tick: 0.25 },
  SPX500: { root: "MES", label: "Micro E-mini S&P 500", pointValue: 5, tick: 0.25 },
  US30: { root: "MYM", label: "Micro E-mini Dow", pointValue: 0.5, tick: 1 },
  XAUUSD: { root: "MGC", label: "Micro Gold", pointValue: 10, tick: 0.1 },
  XAGUSD: { root: "SIL", label: "Micro Silver", pointValue: 1000, tick: 0.005 },
};

export const FUTURES_SYMBOLS = Object.keys(FUTURES_ROOT) as CanonSymbol[];

export function databentoKey(): string | null {
  const k = process.env.DATABENTO_API_KEY?.trim();
  return k ? k : null;
}

// ── Protocol helpers (pure, tested) ─────────────────────────────────────────

export function cramResponse(challenge: string, key: string): string {
  return `${createHash("sha256").update(`${challenge}|${key}`).digest("hex")}-${key.slice(-5)}`;
}

export function authLine(challenge: string, key: string): string {
  return `auth=${cramResponse(challenge, key)}|dataset=GLBX.MDP3|encoding=json|ts_out=0|client=WickBetts/1.0|heartbeat_interval_s=30\n`;
}

export function subscribeLine(roots: string[], start: string | number | null): string {
  return `schema=ohlcv-1m|stype_in=continuous|symbols=${roots.map((r) => `${r}.v.0`).join(",")}|snapshot=0|is_last=1${start !== null ? `|start=${start}` : ""}\n`;
}

/** Fixed-point (1e-9) or decimal string/number → price. */
export function px(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const s = String(v);
  if (s.includes(".")) {
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  }
  const n = Number(s);
  if (!Number.isFinite(n)) return null;
  // Raw fixed-point integers are 1e9 × price; anything that small is already a price.
  return Math.abs(n) > 1e7 ? n / 1e9 : n;
}

/** ns timestamp (string or number) or ISO string → ms. */
export function tsMs(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const s = String(v);
  if (/^\d{13,}$/.test(s)) return Math.floor(Number(s.slice(0, s.length - 6)));
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

// ── Bar store ───────────────────────────────────────────────────────────────

const MIN = 60_000;
/** root → minute start ms → bar */
const minuteBars = new Map<string, Map<number, VBar>>();
/** instrument_id → root, from symbol-mapping records */
const instrumentRoot = new Map<number, string>();
/** root → current contract (e.g. MNQZ6), for order routing */
const frontContract = new Map<string, string>();

export function contractFor(root: string): string | null {
  return frontContract.get(root) ?? null;
}

export function applyRecord(rec: any): void {
  const rtype = Number(rec?.hd?.rtype);
  const iid = Number(rec?.hd?.instrument_id);
  if (rtype === 22) {
    // Symbol mapping: "MNQ.v.0" → instrument id (and the raw contract, e.g. "MNQZ6").
    const inSym = String(rec.stype_in_symbol ?? "");
    const root = inSym.split(".")[0];
    if (root) {
      instrumentRoot.set(iid, root);
      const raw = String(rec.stype_out_symbol ?? "");
      if (raw && !/^\d+$/.test(raw)) frontContract.set(root, raw);
    }
    return;
  }
  if (rtype === 21) {
    lastError = String(rec.err ?? "gateway error").slice(0, 200);
    return;
  }
  if (rtype !== 33 && rtype !== 32 && rtype !== 34 && rtype !== 35) return; // ohlcv-1s/1m/1h/1d
  const root = instrumentRoot.get(iid) ?? (typeof rec.symbol === "string" ? rec.symbol.split(".")[0] : null);
  if (!root) return;
  const t = tsMs(rec.hd?.ts_event);
  const o = px(rec.open);
  const h = px(rec.high);
  const l = px(rec.low);
  const c = px(rec.close);
  if (t === null || o === null || h === null || l === null || c === null) return;
  const store = minuteBars.get(root) ?? new Map<number, VBar>();
  minuteBars.set(root, store);
  store.set(Math.floor(t / MIN) * MIN, { t: Math.floor(t / MIN) * MIN, o, h, l, c, v: Number(rec.volume) || 0 });
  // Live price hub (shown in GenesisFX terms once compared with its quotes).
  const canon = Object.entries(FUTURES_ROOT).find(([, f]) => f!.root === root)?.[0];
  if (canon) setLive(canon, c, "databento");
  lastBarAt = Math.max(lastBarAt, t);
  // Keep ~3 days of minutes in memory.
  if (store.size > 4_500) {
    const cut = Date.now() - 3 * 86_400_000;
    for (const k of store.keys()) if (k < cut) store.delete(k);
  }
}

/** Roll 1-minute bars into tfMs bars (UTC-aligned), volume summed. */
export function aggregate(bars: VBar[], tfMs: number): VBar[] {
  const out = new Map<number, VBar>();
  for (const b of [...bars].sort((a, z) => a.t - z.t)) {
    const k = Math.floor(b.t / tfMs) * tfMs;
    const cur = out.get(k);
    if (!cur) out.set(k, { t: k, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v ?? 0 });
    else {
      cur.h = Math.max(cur.h, b.h);
      cur.l = Math.min(cur.l, b.l);
      cur.c = b.c;
      cur.v = (cur.v ?? 0) + (b.v ?? 0);
    }
  }
  return [...out.values()].sort((a, z) => a.t - z.t);
}

// ── Live session ────────────────────────────────────────────────────────────

let sock: net.Socket | null = null;
let connecting = false;
let connected = false;
let lastError: string | null = null;
let lastBarAt = 0;
let attempt = 0;
let started = false;

export function databentoStatus() {
  return {
    configured: Boolean(databentoKey()),
    connected,
    lastError,
    lastBarAt: lastBarAt || null,
    contracts: Object.fromEntries(frontContract),
    symbols: Object.fromEntries([...minuteBars.entries()].map(([r, m]) => [r, m.size])),
  };
}

/** Starts (once) and keeps the live session up. */
export function startDatabento(): void {
  if (started || !databentoKey()) return;
  started = true;
  connect();
}

function connect(): void {
  const key = databentoKey();
  if (!key || connecting || sock) return;
  connecting = true;
  const s = net.connect({ host: "glbx-mdp3.lsg.databento.com", port: 13000 });
  sock = s;
  s.setEncoding("utf8");
  s.setKeepAlive(true, 30_000);
  let buf = "";
  let phase: "greeting" | "challenge" | "auth" | "data" = "greeting";
  s.on("data", (chunk: string) => {
    buf += chunk;
    let nl: number;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      if (phase === "greeting") {
        phase = "challenge";
        if (!line.startsWith("cram=")) continue; // greeting (lsg_version=…)
      }
      if (phase === "challenge") {
        if (!line.startsWith("cram=")) continue;
        s.write(authLine(line.slice(5), key));
        phase = "auth";
        continue;
      }
      if (phase === "auth") {
        const kv = Object.fromEntries(line.split("|").map((p) => p.split("=") as [string, string]));
        if (kv.success !== "1") {
          lastError = `auth failed: ${kv.error ?? line}`.slice(0, 200);
          logger.warn(`[databento] ${lastError}`);
          s.destroy();
          return;
        }
        // Replay the last 24 h, then stream live.
        s.write(subscribeLine(FUTURES_SYMBOLS.map((x) => FUTURES_ROOT[x]!.root), 0));
        s.write("start_session\n");
        phase = "data";
        connected = true;
        connecting = false;
        attempt = 0;
        lastError = null;
        logger.info(`[databento] live CME feed connected (${FUTURES_SYMBOLS.map((x) => FUTURES_ROOT[x]!.root).join(", ")})`);
        continue;
      }
      try {
        applyRecord(JSON.parse(line));
      } catch {
        /* non-JSON line */
      }
    }
  });
  const drop = (why: string) => {
    if (sock !== s) return;
    sock = null;
    connecting = false;
    if (connected) logger.warn(`[databento] feed dropped: ${why}`);
    connected = false;
    if (!lastError) lastError = why;
    const wait = Math.min(120_000, 2_000 * 2 ** Math.min(attempt++, 6));
    setTimeout(connect, wait).unref?.();
  };
  s.on("error", (e) => drop(e.message));
  s.on("close", () => drop("connection closed"));
}

// ── Historical HTTP (older bars) ────────────────────────────────────────────

const histCache = new Map<string, { at: number; bars: VBar[] }>();

async function historical(root: string, schema: "ohlcv-1m" | "ohlcv-1h", fromMs: number, toMs: number): Promise<VBar[]> {
  const key = databentoKey();
  if (!key) throw new Error("DATABENTO_API_KEY not set");
  const ck = `${root}:${schema}:${Math.floor(fromMs / 3_600_000)}:${Math.floor(toMs / 3_600_000)}`;
  const hit = histCache.get(ck);
  if (hit && Date.now() - hit.at < 30 * MIN) return hit.bars;
  const form = new URLSearchParams({
    dataset: "GLBX.MDP3",
    symbols: `${root}.v.0`,
    stype_in: "continuous",
    schema,
    start: new Date(fromMs).toISOString(),
    end: new Date(toMs).toISOString(),
    encoding: "json",
    pretty_px: "true",
    pretty_ts: "true",
  });
  const res = await fetch("https://hist.databento.com/v0/timeseries.get_range", {
    method: "POST",
    headers: { Authorization: `Basic ${Buffer.from(`${key}:`).toString("base64")}`, "content-type": "application/x-www-form-urlencoded" },
    body: form,
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  if (!res.ok) {
    // Asking past the available end: retry once ending where it says data stops.
    const m = /available.*?(\d{4}-\d{2}-\d{2}T[\d:.]+Z?)/i.exec(text);
    if (res.status === 422 && m && Date.parse(m[1]) > fromMs) return historical(root, schema, fromMs, Date.parse(m[1]));
    throw new Error(`Databento ${res.status}: ${text.slice(0, 160)}`);
  }
  const bars: VBar[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      const t = tsMs(r.hd?.ts_event);
      const o = px(r.open);
      const h = px(r.high);
      const l = px(r.low);
      const c = px(r.close);
      if (t !== null && o !== null && h !== null && l !== null && c !== null) bars.push({ t, o, h, l, c, v: Number(r.volume) || 0 });
    } catch {
      /* skip */
    }
  }
  histCache.set(ck, { at: Date.now(), bars });
  return bars;
}

/**
 * Futures bars for one of our symbols at a timeframe (5m, 15m, 30m, 1H, 4H, 1D),
 * live minutes (last 24 h) merged over historical bars.
 */
export async function futuresBars(sym: CanonSymbol, tfMs: number, fromMs: number, toMs: number): Promise<VBar[]> {
  const f = FUTURES_ROOT[sym];
  if (!f) throw new Error(`${sym} has no CME micro future`);
  startDatabento();
  const live = [...(minuteBars.get(f.root)?.values() ?? [])].filter((b) => b.t >= fromMs && b.t <= toMs);
  const liveFrom = live.length ? Math.min(...live.map((b) => b.t)) : toMs;
  let older: VBar[] = [];
  if (fromMs < liveFrom - 5 * MIN) {
    try {
      const schema = tfMs >= 3_600_000 ? "ohlcv-1h" : "ohlcv-1m";
      older = (await historical(f.root, schema, fromMs, liveFrom)).filter((b) => b.t < liveFrom);
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }
  const merged = aggregate([...older, ...live], tfMs);
  return merged.filter((b) => b.t >= Math.floor(fromMs / tfMs) * tfMs && b.t <= toMs);
}

/** Latest price (last live minute close) for one of our symbols. */
export function lastFuturesPrice(sym: CanonSymbol): { price: number; at: number } | null {
  const f = FUTURES_ROOT[sym];
  const store = f ? minuteBars.get(f.root) : null;
  if (!store?.size) return null;
  let last: VBar | null = null;
  for (const b of store.values()) if (!last || b.t > last.t) last = b;
  return last ? { price: last.c, at: last.t } : null;
}
