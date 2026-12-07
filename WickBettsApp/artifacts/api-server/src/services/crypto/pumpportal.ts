// PumpPortal (third-party pump.fun API): the free new-token and migration
// streams, and the Local Transaction API, which builds an unsigned buy/sell
// transaction that we sign with the bot wallet and send ourselves.
// https://pumpportal.fun — fee 0.5% per Local trade.

import { logger } from "../../lib/logger.js";
import { bondingPct } from "./curve.js";

export interface NewToken {
  mint: string;
  name: string;
  symbol: string;
  creator: string | null;
  uri: string | null;
  /** SOL the creator bought at launch. */
  initialBuySol: number;
  marketCapSol: number | null;
  bondingPct: number | null;
  at: number;
}

export interface Migration {
  mint: string;
  pool: string | null;
  at: number;
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : typeof v === "string" && v !== "" && Number.isFinite(Number(v)) ? Number(v) : null);

/** Parses one stream message into a new token or a migration (or null). */
export function parseFeedMessage(text: string, now = Date.now()): { kind: "new"; token: NewToken } | { kind: "migration"; migration: Migration } | null {
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return null;
  }
  const mint = typeof o.mint === "string" ? o.mint : null;
  if (!mint) return null;
  const txType = typeof o.txType === "string" ? o.txType : "";
  if (txType === "migrate" || txType === "migration") {
    return { kind: "migration", migration: { mint, pool: typeof o.pool === "string" ? o.pool : null, at: now } };
  }
  if (txType === "create" || (o.name !== undefined && o.vTokensInBondingCurve !== undefined)) {
    const vTokens = num(o.vTokensInBondingCurve);
    return {
      kind: "new",
      token: {
        mint,
        name: String(o.name ?? "").slice(0, 80),
        symbol: String(o.symbol ?? "").slice(0, 20),
        creator: typeof o.traderPublicKey === "string" ? o.traderPublicKey : null,
        uri: typeof o.uri === "string" ? o.uri : null,
        initialBuySol: num(o.solAmount) ?? 0,
        marketCapSol: num(o.marketCapSol),
        bondingPct: vTokens !== null ? bondingPct(vTokens) : null,
        at: now,
      },
    };
  }
  return null;
}

/**
 * Keeps one WebSocket open to PumpPortal (their rules: one connection,
 * resubscribe on it), reconnecting with backoff. Calls back per event.
 */
export class PumpFeed {
  private ws: WebSocket | null = null;
  private stopped = false;
  private retry = 0;
  connectedAt: number | null = null;
  lastMessageAt: number | null = null;
  lastError: string | null = null;

  private readonly onNew: (t: NewToken) => void;
  private readonly onMigration: (m: Migration) => void;

  constructor(onNew: (t: NewToken) => void, onMigration: (m: Migration) => void) {
    this.onNew = onNew;
    this.onMigration = onMigration;
  }

  start(): void {
    this.stopped = false;
    if (this.ws) return;
    this.open();
  }

  stop(): void {
    this.stopped = true;
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
    this.ws = null;
    this.connectedAt = null;
  }

  get connected(): boolean {
    return this.connectedAt !== null;
  }

  private open(): void {
    const key = process.env.PUMPPORTAL_API_KEY;
    const url = `wss://pumpportal.fun/api/data${key ? `?api-key=${encodeURIComponent(key)}` : ""}`;
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    ws.addEventListener("open", () => {
      this.retry = 0;
      this.connectedAt = Date.now();
      this.lastError = null;
      ws.send(JSON.stringify({ method: "subscribeNewToken" }));
      ws.send(JSON.stringify({ method: "subscribeMigration" }));
      logger.info("[crypto] PumpPortal feed connected");
    });
    ws.addEventListener("message", (ev: MessageEvent) => {
      this.lastMessageAt = Date.now();
      const text = typeof ev.data === "string" ? ev.data : "";
      const msg = parseFeedMessage(text);
      if (!msg) return;
      try {
        if (msg.kind === "new") this.onNew(msg.token);
        else this.onMigration(msg.migration);
      } catch (err) {
        logger.warn({ err }, "[crypto] feed handler failed");
      }
    });
    ws.addEventListener("error", () => {
      this.lastError = "PumpPortal websocket error";
    });
    ws.addEventListener("close", () => {
      this.ws = null;
      this.connectedAt = null;
      if (!this.stopped) this.scheduleReconnect();
    });
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    // 5s, 10s, 20s … capped at 5 min; PumpPortal bans clients that hammer it.
    const delay = Math.min(300_000, 5_000 * 2 ** this.retry++);
    const t = setTimeout(() => this.open(), delay);
    t.unref?.();
  }
}

export interface TradeRequest {
  publicKey: string;
  action: "buy" | "sell";
  mint: string;
  /** SOL for buys; tokens or a percent string like "100%" for sells. */
  amount: number | string;
  denominatedInSol: boolean;
  slippagePct: number;
  priorityFeeSol: number;
  pool?: "pump" | "pump-amm" | "raydium" | "auto";
}

/** Asks PumpPortal to build an unsigned transaction. Returns its raw bytes. */
export async function buildTrade(req: TradeRequest): Promise<Uint8Array> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 15_000);
  try {
    const res = await fetch("https://pumpportal.fun/api/trade-local", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        publicKey: req.publicKey,
        action: req.action,
        mint: req.mint,
        amount: req.amount,
        denominatedInSol: req.denominatedInSol ? "true" : "false",
        slippage: req.slippagePct,
        priorityFee: req.priorityFeeSol,
        pool: req.pool ?? "auto",
      }),
      signal: ctrl.signal,
    });
    if (res.status !== 200) {
      const body = await res.text().catch(() => "");
      throw new Error(`PumpPortal trade-local ${res.status}: ${body.slice(0, 200) || res.statusText}`);
    }
    return new Uint8Array(await res.arrayBuffer());
  } finally {
    clearTimeout(t);
  }
}
