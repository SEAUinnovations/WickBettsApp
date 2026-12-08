// TradeLocker Streams API: account status, positions and closes pushed over one
// Socket.IO connection, so the bot stops polling /state and /positions.
//
// Contract: https://tradelocker.github.io/streams-api-docs/ (AsyncAPI 3.0).
//   - wss://api.tradelocker.com, namespace /streams-api, path /streams-api/socket.io,
//     websocket transport only, header `developer-api-key`.
//   - Account tokens: POST {backend}/auth/jwt/accounts/tokens {email,password,server}
//     (without the developer key). Brand and account come from the token's claims.
//   - emit "subscriptions" {action:"SUBSCRIBE", token} with an ack; snapshot then
//     Property SyncEnd, then live "stream" messages.
//
// Socket.IO is spoken by hand (Engine.IO v4 text frames over Node's built-in
// WebSocket) so the server needs no extra dependency. Only what this contract
// uses is implemented: open, ping/pong, namespace connect, events, acks.
//
// Prices are NOT in this stream; quotes and bars still come from REST.

import { logger } from "../../lib/logger.js";
import { openWs } from "./wsClient.js";

type WsFactory = (url: string, headers: Record<string, string>) => WsLike;
let wsFactory: WsFactory = (url, headers) => openWs(url, headers);
/** Tests swap in a fake socket. */
export function setWsFactory(f: WsFactory): void {
  wsFactory = f;
}

// Production serves demo and live accounts. api-dev is TradeLocker's staging
// environment (staging accounts and tokens only), so it's never used.
export const STREAMS_URL = /api-dev\./i.test(process.env.TRADELOCKER_STREAMS_URL ?? "") ? "https://api.tradelocker.com" : (process.env.TRADELOCKER_STREAMS_URL ?? "https://api.tradelocker.com");
const NS = "/streams-api";
const PATH = "/streams-api/socket.io/";
const SUBSCRIBE_ACK_TIMEOUT_MS = 70_000;
const TOKEN_REFRESH_MARGIN_MS = 60_000;
const FATAL_RETRY_MS = 30 * 60_000;

export function developerKey(): string | null {
  const k = process.env.TRADELOCKER_DEVELOPER_API_KEY?.trim();
  return k ? k : null;
}

// ── Wire format ──────────────────────────────────────────────────────────────

export type Packet =
  | { kind: "open"; pingInterval: number; pingTimeout: number }
  | { kind: "ping" }
  | { kind: "close" }
  | { kind: "nsConnect" }
  | { kind: "nsDisconnect" }
  | { kind: "nsError"; data: unknown }
  | { kind: "event"; name: string; args: unknown[]; id: number | null }
  | { kind: "ack"; id: number; args: unknown[] }
  | { kind: "other"; raw: string };

/** Parses one Engine.IO text frame (with its Socket.IO packet, if any). */
export function parseFrame(raw: string): Packet {
  const eio = raw[0];
  if (eio === "0") {
    try {
      const j = JSON.parse(raw.slice(1));
      return { kind: "open", pingInterval: Number(j.pingInterval) || 25_000, pingTimeout: Number(j.pingTimeout) || 20_000 };
    } catch {
      return { kind: "other", raw };
    }
  }
  if (eio === "2") return { kind: "ping" };
  if (eio === "1") return { kind: "close" };
  if (eio !== "4") return { kind: "other", raw };

  const sio = raw[1];
  let rest = raw.slice(2);
  // Namespace ("/streams-api,") is present for every non-root namespace packet.
  if (rest.startsWith("/")) {
    const comma = rest.indexOf(",");
    if (comma === -1) rest = "";
    else rest = rest.slice(comma + 1);
  }
  if (sio === "0") return { kind: "nsConnect" };
  if (sio === "1") return { kind: "nsDisconnect" };
  if (sio === "4") {
    try {
      return { kind: "nsError", data: JSON.parse(rest) };
    } catch {
      return { kind: "nsError", data: rest };
    }
  }
  if (sio === "2" || sio === "3") {
    const m = /^(\d*)([\s\S]*)$/.exec(rest);
    const id = m && m[1] ? Number(m[1]) : null;
    let arr: unknown[] = [];
    try {
      const parsed = JSON.parse(m ? m[2] : rest);
      if (Array.isArray(parsed)) arr = parsed;
    } catch {
      return { kind: "other", raw };
    }
    if (sio === "3") return id === null ? { kind: "other", raw } : { kind: "ack", id, args: arr };
    const [name, ...args] = arr;
    return typeof name === "string" ? { kind: "event", name, args, id } : { kind: "other", raw };
  }
  return { kind: "other", raw };
}

export function encodeConnect(): string {
  return `40${NS},`;
}
export function encodeEvent(name: string, payload: unknown, ackId: number | null): string {
  return `42${NS},${ackId ?? ""}${JSON.stringify([name, payload])}`;
}

/** Reads `brand` and `aid` from a JWT payload (the server verifies the signature). */
export function jwtClaims(token: string): { brand: string; aid: string } | null {
  try {
    const p = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"));
    return typeof p.brand === "string" && typeof p.aid === "string" ? { brand: p.brand, aid: p.aid } : null;
  } catch {
    return null;
  }
}

/** "D#2682389" → "2682389" (the id our REST calls use). */
export function bareAccountId(aid: string): string {
  const i = aid.indexOf("#");
  return i === -1 ? aid : aid.slice(i + 1);
}

// ── Account state kept from the stream ───────────────────────────────────────

export interface StreamPosition {
  positionId: string;
  instrument: string;
  side: "buy" | "sell";
  lots: number;
  openPrice: number;
}

export interface StreamAccount {
  key: string; // `${brand}#${aid}`
  brandId: string;
  aid: string;
  token: string;
  expiresAt: number;
  source: string;
  subscribed: boolean;
  synced: boolean;
  status: {
    currency: string | null;
    balance: number | null;
    equity: number | null;
    marginUsed: number | null;
    marginAvailable: number | null;
    pnl: Map<string, number>;
  } | null;
  positions: Map<string, StreamPosition>;
  lastMessageAt: number;
  /** Positions closed by the broker since the runner last asked (id → close price). */
  closed: Map<string, { price: number | null; at: number }>;
}

const num = (v: unknown): number | null => {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** Applies one `stream` message. Unknown types are ignored (the contract may add more). */
export function applyStreamMessage(acct: StreamAccount, m: any, now = Date.now()): void {
  acct.lastMessageAt = now;
  switch (m?.type) {
    case "AccountStatus": {
      const pnl = new Map<string, number>();
      for (const p of Array.isArray(m.positionPnLs) ? m.positionPnLs : []) {
        const v = num(p?.pnl);
        if (p?.positionId && v !== null) pnl.set(String(p.positionId), v);
      }
      const balance = num(m.balance);
      acct.status = {
        currency: typeof m.currency === "string" ? m.currency : null,
        balance,
        equity: num(m.equity) ?? balance,
        marginUsed: num(m.marginUsed),
        marginAvailable: num(m.marginAvailable),
        pnl,
      };
      break;
    }
    case "Position": {
      const id = String(m.positionId ?? "");
      if (!id) break;
      const lots = num(m.lots) ?? 0;
      if (lots <= 0) {
        acct.positions.delete(id);
        break;
      }
      acct.positions.set(id, {
        positionId: id,
        instrument: String(m.instrument ?? ""),
        side: String(m.side).toUpperCase() === "SELL" ? "sell" : "buy",
        lots,
        openPrice: num(m.openPrice) ?? 0,
      });
      break;
    }
    case "ClosePosition": {
      const id = String(m.positionId ?? "");
      if (!id) break;
      acct.positions.delete(id);
      acct.closed.set(id, { price: num(m.closePrice), at: now });
      if (acct.closed.size > 200) acct.closed.delete(acct.closed.keys().next().value as string);
      break;
    }
    case "Property":
      if (m.name === "SyncEnd") acct.synced = true;
      else if (m.name === "Disconnected") {
        acct.synced = false;
        acct.subscribed = false;
      }
      break;
    default:
  }
}

// ── The hub: one connection for every account ────────────────────────────────

export interface TokenSource {
  /** POST /auth/jwt/accounts/tokens for one TradeLocker login. */
  fetchTokens(): Promise<{ accessToken: string; expireDate: string; accountId?: string }[]>;
}

type WsLike = {
  readyState: number;
  send(data: string): void;
  close(): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
};

class StreamsHub {
  readonly accounts = new Map<string, StreamAccount>();
  private sources = new Map<string, TokenSource>();
  private ws: WsLike | null = null;
  private connected = false; // `connection` {code: connected} received
  private connecting = false;
  private fatal: string | null = null;
  private lastError: string | null = null;
  private attempt = 0;
  private nextAck = 1;
  private acks = new Map<number, (args: unknown[]) => void>();
  private pingTimer: NodeJS.Timeout | null = null;
  private pingTimeoutMs = 45_000;
  private lastFrameAt = 0;
  private generation = 0;
  private connectedAt: number | null = null;
  private lastFailLogAt = 0;
  private tokenCheck: string | null = null;

  /** Adds a login (idempotent by key) and makes sure the connection is up. */
  register(key: string, source: TokenSource): void {
    if (!developerKey()) return;
    const isNew = !this.sources.has(key);
    this.sources.set(key, source);
    // Check the account-token step right away (independent of the developer
    // key), so the log shows whether the login yields valid stream tokens.
    if (isNew) void this.checkTokens(key);
    if (isNew && this.connected) void this.subscribeSource(key, this.generation);
    this.ensureConnected();
  }

  /** Snapshot for an account, or null when the stream can't vouch for it right now. */
  account(bareId: string): StreamAccount | null {
    if (!this.connected) return null;
    for (const a of this.accounts.values()) {
      if (bareAccountId(a.aid) === bareId && a.subscribed && a.synced) return a;
    }
    return null;
  }

  /** Try again now (e.g. once TradeLocker confirms Streams is enabled) instead of waiting for the 30-minute recheck. */
  retryNow(): void {
    this.fatal = null;
    this.attempt = 0;
    this.ensureConnected();
  }

  status() {
    return {
      enabled: Boolean(developerKey()),
      connected: this.connected,
      connectedAt: this.connectedAt,
      fatal: this.fatal,
      lastError: this.lastError,
      tokenCheck: this.tokenCheck,
      accounts: [...this.accounts.values()].map((a) => ({
        account: a.aid,
        subscribed: a.subscribed,
        synced: a.synced,
        positions: a.positions.size,
        lastMessageAt: a.lastMessageAt || null,
      })),
    };
  }

  private ensureConnected(): void {
    if (this.ws || this.connecting || this.fatal || !developerKey() || this.sources.size === 0) return;
    this.connecting = true;
    const url = new URL(PATH, STREAMS_URL.replace(/^http/, "ws"));
    url.searchParams.set("EIO", "4");
    url.searchParams.set("transport", "websocket");
    let ws: WsLike;
    try {
      ws = wsFactory(url.toString(), { "developer-api-key": developerKey()!, "User-Agent": "WickBetts-AutoTrader/1.0" });
    } catch (err) {
      this.connecting = false;
      this.fail(`could not open the stream: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    this.ws = ws;
    ws.onmessage = (ev) => {
      this.lastFrameAt = Date.now();
      if (typeof ev.data === "string") this.onFrame(ev.data);
    };
    ws.onerror = () => {
      /* onclose follows */
    };
    ws.onclose = (ev) => {
      this.connecting = false;
      this.dropConnection(`socket closed${ev?.code ? ` (${ev.code}${ev.reason ? `: ${ev.reason}` : ""})` : ""}`);
    };
  }

  private onFrame(raw: string): void {
    const p = parseFrame(raw);
    switch (p.kind) {
      case "open":
        this.pingTimeoutMs = p.pingInterval + p.pingTimeout + 5_000;
        this.send(encodeConnect());
        this.watchdog();
        break;
      case "ping":
        this.send("3");
        break;
      case "close":
      case "nsDisconnect":
        this.ws?.close();
        break;
      case "nsError":
        this.lastError = `namespace refused: ${JSON.stringify(p.data).slice(0, 200)}`;
        this.ws?.close();
        break;
      case "ack": {
        const cb = this.acks.get(p.id);
        if (cb) {
          this.acks.delete(p.id);
          cb(p.args);
        }
        break;
      }
      case "event":
        if (p.name === "connection") this.onConnectionStatus(p.args[0] as any);
        else if (p.name === "stream") this.onStream(p.args[0] as any);
        break;
      default:
    }
  }

  private onConnectionStatus(s: { status?: string; code?: string; message?: string }): void {
    if (s?.status === "ok" && s.code === "connected") {
      this.connecting = false;
      this.connected = true;
      this.connectedAt = Date.now();
      this.attempt = 0;
      this.lastError = null;
      const gen = ++this.generation;
      logger.info("[tradelocker-stream] connected");
      for (const key of this.sources.keys()) void this.subscribeSource(key, gen);
      return;
    }
    if (s?.status === "ok" && s.code === "disconnected") {
      this.lastError = "server is restarting the stream";
      return;
    }
    const code = String(s?.code ?? "unknown");
    if (code.startsWith("unauthorized.")) {
      // Don't hammer the server with a rejected key (the spec says stop), but
      // look again every 30 minutes so a key TradeLocker enables later is
      // picked up without a redeploy. TradeLocker's message shows the key
      // masked (e.g. 'tl-abc***'), safe to log, so the prefix can be checked.
      const masked = typeof s?.message === "string" ? s.message.replace(/'([^']{0,8})[^']*'/g, "'$1***'") : "";
      this.fatal = `TradeLocker rejected the developer API key (${code})${masked ? `: ${masked}` : ""}. Ask TradeLocker to enable Streams API access for this key; rechecking every 30 min.`;
      logger.warn(`[tradelocker-stream] ${this.fatal}`);
      setTimeout(() => {
        this.fatal = null;
        this.attempt = 0;
        this.ensureConnected();
      }, FATAL_RETRY_MS).unref?.();
    } else {
      this.lastError = `handshake refused: ${code}${s?.message ? ` (${s.message})` : ""}`;
    }
  }

  private onStream(m: any): void {
    if (!m || typeof m !== "object") return;
    const key = `${m.brandId}#${m.accountId}`;
    const acct = this.accounts.get(key);
    if (!acct) return;
    const wasSubscribed = acct.subscribed;
    applyStreamMessage(acct, m);
    // The server ended this one account: subscribe it again shortly.
    if (m.type === "Property" && m.name === "Disconnected" && wasSubscribed && this.connected) {
      const gen = this.generation;
      setTimeout(() => void this.subscribeAccount(key, gen), 2_000).unref?.();
    }
  }

  private async subscribeSource(sourceKey: string, gen: number): Promise<void> {
    try {
      await this.refreshTokens(sourceKey);
    } catch (err) {
      this.lastError = `account tokens: ${err instanceof Error ? err.message : String(err)}`;
      logger.warn(`[tradelocker-stream] ${this.lastError}`);
      setTimeout(() => {
        if (gen === this.generation && this.connected) void this.subscribeSource(sourceKey, gen);
      }, 60_000).unref?.();
      return;
    }
    for (const a of this.accounts.values()) {
      if (a.source === sourceKey && !a.subscribed) await this.subscribeAccount(a.key, gen);
    }
  }

  /** Logs which accounts the login gets stream tokens for (never the tokens themselves). */
  private async checkTokens(sourceKey: string): Promise<void> {
    try {
      await this.refreshTokens(sourceKey);
      const mine = [...this.accounts.values()].filter((a) => a.source === sourceKey);
      this.tokenCheck = mine.length
        ? `account tokens OK: ${mine.map((a) => `${a.brandId} ${a.aid} (expires ${new Date(a.expiresAt).toISOString().slice(11, 16)} UTC)`).join(", ")}`
        : "account tokens: the login returned no accounts";
    } catch (err) {
      this.tokenCheck = `account tokens FAILED: ${err instanceof Error ? err.message : String(err)}`;
    }
    logger.info(`[tradelocker-stream] ${this.tokenCheck}`);
  }

  private async refreshTokens(sourceKey: string): Promise<void> {
    const src = this.sources.get(sourceKey);
    if (!src) return;
    const rows = await src.fetchTokens();
    for (const r of rows) {
      const c = jwtClaims(r.accessToken);
      if (!c) continue;
      const key = `${c.brand}#${c.aid}`;
      const prev = this.accounts.get(key);
      const expiresAt = Date.parse(r.expireDate) || Date.now() + 10 * 60_000;
      if (prev) {
        prev.token = r.accessToken;
        prev.expiresAt = expiresAt;
        prev.source = sourceKey;
      } else {
        this.accounts.set(key, {
          key,
          brandId: c.brand,
          aid: c.aid,
          token: r.accessToken,
          expiresAt,
          source: sourceKey,
          subscribed: false,
          synced: false,
          status: null,
          positions: new Map(),
          lastMessageAt: 0,
          closed: new Map(),
        });
      }
    }
  }

  private async subscribeAccount(key: string, gen: number, attempt = 0): Promise<void> {
    if (gen !== this.generation || !this.connected) return;
    let acct = this.accounts.get(key);
    if (!acct) return;
    if (acct.expiresAt - Date.now() < TOKEN_REFRESH_MARGIN_MS) {
      try {
        await this.refreshTokens(acct.source);
      } catch {
        /* retried below */
      }
      acct = this.accounts.get(key);
      if (!acct) return;
    }
    // A new snapshot is coming: drop what we had so closed positions don't linger.
    acct.synced = false;
    acct.positions.clear();
    const ack = (await this.emitWithAck("subscriptions", { action: "SUBSCRIBE", token: acct.token }, SUBSCRIBE_ACK_TIMEOUT_MS)) as {
      code?: string;
    } | null;
    const code = String(ack?.code ?? "ackTimeout");
    if (code === "connected" || code === "alreadyConnectedError") {
      acct.subscribed = true;
      // SyncEnd arrives before the ack; if it was missed, the snapshot is still complete.
      acct.synced = true;
      logger.info(`[tradelocker-stream] streaming ${key}`);
      return;
    }
    if (code === "clientNotFound" || code.startsWith("validationError")) {
      this.lastError = `subscribe ${key}: ${code}`;
      return;
    }
    if (code === "invalidJwt") acct.expiresAt = 0;
    this.lastError = `subscribe ${key}: ${code}`;
    const wait = Math.min(60_000, 1_000 * 2 ** Math.min(attempt, 6)) * (0.5 + Math.random());
    setTimeout(() => void this.subscribeAccount(key, gen, attempt + 1), wait).unref?.();
  }

  private emitWithAck(name: string, payload: unknown, timeoutMs: number): Promise<unknown> {
    return new Promise((resolve) => {
      const id = this.nextAck++;
      const timer = setTimeout(() => {
        this.acks.delete(id);
        resolve(null);
      }, timeoutMs);
      timer.unref?.();
      this.acks.set(id, (args) => {
        clearTimeout(timer);
        resolve(args[0]);
      });
      if (!this.send(encodeEvent(name, payload, id))) {
        clearTimeout(timer);
        this.acks.delete(id);
        resolve(null);
      }
    });
  }

  private send(frame: string): boolean {
    if (!this.ws || this.ws.readyState !== 1) return false;
    try {
      this.ws.send(frame);
      return true;
    } catch {
      return false;
    }
  }

  /** The server pings us; if frames stop arriving the connection is dead. */
  private watchdog(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.lastFrameAt = Date.now();
    this.pingTimer = setInterval(() => {
      if (Date.now() - this.lastFrameAt > this.pingTimeoutMs) this.ws?.close();
    }, 5_000);
    this.pingTimer.unref?.();
  }

  private fail(msg: string): void {
    this.lastError = msg;
    logger.warn(`[tradelocker-stream] ${msg}`);
    this.scheduleReconnect();
  }

  private dropConnection(reason: string): void {
    const was = this.connected;
    this.ws = null;
    this.connected = false;
    this.connectedAt = null;
    this.generation++;
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
    for (const cb of this.acks.values()) cb([null]);
    this.acks.clear();
    for (const a of this.accounts.values()) {
      a.subscribed = false;
      a.synced = false;
    }
    if (was) logger.warn(`[tradelocker-stream] disconnected: ${reason}; polling REST until it is back`);
    else if (Date.now() - this.lastFailLogAt > 5 * 60_000) {
      this.lastFailLogAt = Date.now();
      logger.warn(`[tradelocker-stream] could not connect: ${reason}`);
    }
    this.lastError = reason;
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.fatal) return;
    const wait = Math.min(60_000, 1_000 * 2 ** Math.min(this.attempt++, 6)) * (0.5 + Math.random());
    setTimeout(() => this.ensureConnected(), wait).unref?.();
  }
}

export const streamsHub = new StreamsHub();

export function tradeLockerStreamStatus() {
  return streamsHub.status();
}
