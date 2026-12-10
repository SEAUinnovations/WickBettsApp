// Tradovate REST client (demo or live). Needs an API key from Tradovate
// (Application Settings → API Access: a live account with $1,000+ and the
// API Access add-on). Orders only: market data comes from Databento.
//
// Endpoints (https://{demo|live}.tradovateapi.com/v1):
//   POST auth/accesstokenrequest {name,password,appId,appVersion,cid,sec,deviceId}
//        → {accessToken, expirationTime, …} or a time penalty {p-ticket, p-time[, p-captcha]}
//   GET  auth/renewaccesstoken  (tokens last ~90 min)
//   GET  account/list, position/list, order/list, contract/find?name=, contract/item?id=
//   POST cashBalance/getCashBalanceSnapshot {accountId}
//   POST order/placeOSO   market entry + bracket1/bracket2 exits (an OCO pair)
//   POST order/modifyOrder, order/liquidatePosition

import { randomUUID } from "node:crypto";

export type TvEnvironment = "demo" | "live";

export interface TvCreds {
  environment: TvEnvironment;
  /** API-key sign-in (username + password + cid + sec)… */
  username: string;
  password: string;
  cid: number;
  sec: string;
  deviceId?: string;
  /** …or an OAuth token from "Sign in with Tradovate" (no password stored). */
  token?: { accessToken: string; expiresAt: number } | null;
  /** Called whenever the token is renewed, to persist it. */
  onToken?: (t: { accessToken: string; expiresAt: number }) => void;
}

export function tvOauthConfig() {
  const clientId = process.env.TRADOVATE_OAUTH_CLIENT_ID?.trim() || null;
  const clientSecret = process.env.TRADOVATE_OAUTH_CLIENT_SECRET?.trim() || null;
  const domain = process.env.RAILWAY_PUBLIC_DOMAIN?.trim();
  const redirectUri =
    process.env.TRADOVATE_OAUTH_REDIRECT_URI?.trim() || (domain ? `https://${domain}/api/admin/autotrade/tradovate/oauth/callback` : null);
  return { configured: Boolean(clientId && clientSecret && redirectUri), clientId, clientSecret, redirectUri };
}

/** Tradovate's sign-in page for our OAuth app. */
export function tvAuthorizeUrl(clientId: string, redirectUri: string, state: string): string {
  return `https://trader.tradovate.com/oauth?response_type=code&client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(redirectUri)}&state=${encodeURIComponent(state)}`;
}

/** Exchanges the one-time code for an access token. */
export async function tvExchangeCode(env: TvEnvironment, code: string): Promise<{ accessToken: string; expiresAt: number }> {
  const cfg = tvOauthConfig();
  if (!cfg.configured) throw new TradovateError("Tradovate sign-in isn't set up on the server (TRADOVATE_OAUTH_CLIENT_ID / _SECRET).");
  const host = env === "live" ? "https://live.tradovateapi.com" : "https://demo.tradovateapi.com";
  const form = new URLSearchParams({ grant_type: "authorization_code", client_id: cfg.clientId!, client_secret: cfg.clientSecret!, redirect_uri: cfg.redirectUri!, code });
  let last = "";
  for (const path of ["/auth/oauthtoken", "/v1/auth/oauthtoken"]) {
    const res = await fetch(`${host}${path}`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body: form, signal: AbortSignal.timeout(20_000) });
    const json: any = await res.json().catch(() => null);
    if (json?.access_token || json?.accessToken) {
      const ttl = Number(json.expires_in) || 80 * 60;
      return { accessToken: json.access_token ?? json.accessToken, expiresAt: Date.now() + ttl * 1000 };
    }
    last = json?.error_description ?? json?.error ?? `HTTP ${res.status}`;
    if (res.status !== 404) break;
  }
  throw new TradovateError(`Tradovate sign-in failed: ${last}`);
}

export interface TvAccount {
  id: number;
  name: string;
  active?: boolean;
}

export interface TvPosition {
  id: number;
  accountId: number;
  contractId: number;
  netPos: number;
  netPrice: number | null;
}

export interface TvFill {
  at: number;
  side: "buy" | "sell";
  qty: number;
  price: number;
}

/** Pure: Tradovate fill rows → this contract's fills since a time (optionally only these orders), oldest first. */
export function parseFills(rows: unknown, contractId: number, sinceMs: number, orderIds: Set<number> | null): TvFill[] {
  return (Array.isArray(rows) ? rows : [])
    .filter((f: any) => Number(f.contractId) === contractId && f.active !== false && (!orderIds || orderIds.has(Number(f.orderId))))
    .map((f: any) => ({ at: Date.parse(String(f.timestamp)), side: /buy/i.test(String(f.action)) ? ("buy" as const) : ("sell" as const), qty: Number(f.qty) || 0, price: Number(f.price) }))
    .filter((f) => Number.isFinite(f.at) && f.at >= sinceMs && f.qty > 0 && Number.isFinite(f.price))
    .sort((a, b) => a.at - b.at);
}

/**
 * Pure: a round trip from fills. Entry = fills on the trade's side, exit =
 * fills on the other side; prices are qty-weighted. Null until both exist.
 */
export function roundTrip(fills: TvFill[], side: "buy" | "sell"): { entry: number; exit: number; openedAt: number; closedAt: number; qty: number } | null {
  const ins = fills.filter((f) => f.side === side);
  const outs = fills.filter((f) => f.side !== side && ins.length && f.at >= ins[0]!.at);
  if (!ins.length || !outs.length) return null;
  const avg = (xs: TvFill[]) => xs.reduce((a, f) => a + f.price * f.qty, 0) / xs.reduce((a, f) => a + f.qty, 0);
  return { entry: avg(ins), exit: avg(outs), openedAt: ins[0]!.at, closedAt: outs.at(-1)!.at, qty: outs.reduce((a, f) => a + f.qty, 0) };
}

export class TradovateError extends Error {
  readonly status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

export function tvBaseUrl(env: TvEnvironment): string {
  return env === "live" ? "https://live.tradovateapi.com/v1" : "https://demo.tradovateapi.com/v1";
}

/** Explains an access-token response that didn't give a token. Pure. */
export function explainAuth(json: any): string | null {
  if (json?.accessToken) return null;
  if (json?.["p-captcha"]) return "Tradovate wants a captcha for this login (too many attempts). Wait about an hour, then try again.";
  if (json?.["p-ticket"]) return `Tradovate asked to wait ${json["p-time"] ?? "a few"}s before retrying.`;
  if (json?.errorText) return `Tradovate: ${json.errorText}`;
  return "Tradovate returned no access token. Check the username, password, API key ID (cid) and secret.";
}

export class TradovateClient {
  private token: string | null = null;
  private expiresAt = 0;
  private contractNames = new Map<number, string>();
  private contractIds = new Map<string, number>();
  readonly deviceId: string;
  readonly creds: TvCreds;

  constructor(creds: TvCreds) {
    this.creds = creds;
    this.deviceId = creds.deviceId ?? randomUUID();
    if (creds.token) {
      this.token = creds.token.accessToken;
      this.expiresAt = creds.token.expiresAt;
    }
  }

  /** Signed in with OAuth (no password to sign in again with). */
  get isOauth(): boolean {
    return !this.creds.password && !!this.creds.token;
  }

  get environment(): TvEnvironment {
    return this.creds.environment;
  }

  private async login(attempt = 0, ticket?: string): Promise<void> {
    const body: Record<string, unknown> = {
      name: this.creds.username,
      password: this.creds.password,
      appId: "WickBetts AutoTrader",
      appVersion: "1.0",
      cid: this.creds.cid,
      sec: this.creds.sec,
      deviceId: this.deviceId,
    };
    if (ticket) body["p-ticket"] = ticket;
    const res = await fetch(`${tvBaseUrl(this.creds.environment)}/auth/accesstokenrequest`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
    const json: any = await res.json().catch(() => null);
    if (json?.["p-ticket"] && !json?.["p-captcha"] && attempt < 1) {
      const wait = Math.min(60, Number(json["p-time"]) || 5);
      await new Promise((r) => setTimeout(r, wait * 1000));
      return this.login(attempt + 1, json["p-ticket"]);
    }
    const why = explainAuth(json);
    if (why || !res.ok) throw new TradovateError(why ?? `Tradovate sign-in failed (${res.status})`, res.status);
    this.token = json.accessToken;
    this.expiresAt = Date.parse(json.expirationTime) || Date.now() + 80 * 60_000;
  }

  private async ensureToken(): Promise<string> {
    if (this.token && Date.now() < this.expiresAt - 10 * 60_000) return this.token;
    if (this.token && Date.now() < this.expiresAt - 60_000) {
      // Renew before it lapses (cheaper than a new sign-in, and avoids penalties).
      try {
        const json: any = await this.raw("GET", "/auth/renewaccesstoken", undefined, this.token);
        if (json?.accessToken) {
          this.token = json.accessToken;
          this.expiresAt = Date.parse(json.expirationTime) || Date.now() + 80 * 60_000;
          this.creds.onToken?.({ accessToken: this.token!, expiresAt: this.expiresAt });
          return this.token!;
        }
      } catch {
        /* fall through to a fresh sign-in */
      }
    }
    if (this.isOauth || !this.creds.password) {
      if (this.token && Date.now() < this.expiresAt) return this.token;
      throw new TradovateError("Tradovate sign-in expired: tap Sign in with Tradovate again on this account.", 401);
    }
    await this.login();
    return this.token!;
  }

  private async raw(method: "GET" | "POST", path: string, body?: unknown, token?: string): Promise<any> {
    const res = await fetch(`${tvBaseUrl(this.creds.environment)}${path}`, {
      method,
      headers: { accept: "application/json", ...(body ? { "content-type": "application/json" } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(20_000),
    });
    const text = await res.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (res.status === 401) this.token = null;
    if (!res.ok) throw new TradovateError(`Tradovate ${method} ${path} failed (${res.status}): ${(json?.errorText ?? text).toString().slice(0, 200)}`, res.status);
    if (json && typeof json === "object" && json.errorText) throw new TradovateError(`Tradovate: ${json.errorText}`);
    if (json && typeof json === "object" && json.failureReason && json.failureReason !== "None") {
      throw new TradovateError(`Tradovate rejected the order: ${json.failureReason}${json.failureText ? ` (${json.failureText})` : ""}`);
    }
    return json;
  }

  private async call(method: "GET" | "POST", path: string, body?: unknown): Promise<any> {
    return this.raw(method, path, body, await this.ensureToken());
  }

  async listAccounts(): Promise<TvAccount[]> {
    const rows = await this.call("GET", "/account/list");
    return (Array.isArray(rows) ? rows : []).map((a: any) => ({ id: Number(a.id), name: String(a.name), active: a.active !== false }));
  }

  /** Equity = net liquidation value (cash + open P&L). */
  async getEquity(accountId: number): Promise<{ equity: number | null; openPnl: number | null; raw: any }> {
    const s = await this.call("POST", "/cashBalance/getCashBalanceSnapshot", { accountId });
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
    const openPnl = num(s?.openPnL);
    const equity = num(s?.netLiq) ?? (num(s?.totalCashValue) !== null ? num(s?.totalCashValue)! + (openPnl ?? 0) : null);
    return { equity, openPnl, raw: s };
  }

  async getPositions(accountId: number): Promise<TvPosition[]> {
    const rows = await this.call("GET", "/position/list");
    return (Array.isArray(rows) ? rows : [])
      .filter((p: any) => Number(p.accountId) === accountId && Number(p.netPos) !== 0)
      .map((p: any) => ({ id: Number(p.id), accountId: Number(p.accountId), contractId: Number(p.contractId), netPos: Number(p.netPos), netPrice: p.netPrice ?? null }));
  }

  async contractName(contractId: number): Promise<string> {
    const hit = this.contractNames.get(contractId);
    if (hit) return hit;
    const c = await this.call("GET", `/contract/item?id=${contractId}`);
    const name = String(c?.name ?? contractId);
    this.contractNames.set(contractId, name);
    this.contractIds.set(name, contractId);
    return name;
  }

  async contractId(name: string): Promise<number> {
    const hit = this.contractIds.get(name);
    if (hit) return hit;
    const c = await this.call("GET", `/contract/find?name=${encodeURIComponent(name)}`);
    if (!c?.id) throw new TradovateError(`Tradovate doesn't know contract ${name}`);
    this.contractIds.set(name, Number(c.id));
    this.contractNames.set(Number(c.id), name);
    return Number(c.id);
  }

  /**
   * Market entry with a stop and a target as an OCO pair (placeOSO). Prices
   * must be on the contract's tick.
   */
  async placeBracket(a: { accountId: number; accountSpec: string; contract: string; side: "buy" | "sell"; qty: number; stop: number; target: number }): Promise<{ orderId: number | null; stopOrderId: number | null; raw: any }> {
    const action = a.side === "buy" ? "Buy" : "Sell";
    const exit = a.side === "buy" ? "Sell" : "Buy";
    const json = await this.call("POST", "/order/placeOSO", {
      accountSpec: a.accountSpec,
      accountId: a.accountId,
      action,
      symbol: a.contract,
      orderQty: a.qty,
      orderType: "Market",
      isAutomated: true,
      bracket1: { action: exit, orderType: "Stop", stopPrice: a.stop },
      bracket2: { action: exit, orderType: "Limit", price: a.target },
    });
    return { orderId: json?.orderId ?? null, stopOrderId: json?.oso1Id ?? null, raw: json };
  }

  async workingStop(accountId: number, contractId: number): Promise<{ id: number; qty: number; stopPrice: number | null } | null> {
    const rows = await this.call("GET", "/order/list");
    const o = (Array.isArray(rows) ? rows : []).find(
      (r: any) => Number(r.accountId) === accountId && Number(r.contractId) === contractId && /Working|Accepted/i.test(String(r.ordStatus)) && /Stop/i.test(String(r.orderType ?? "Stop")),
    );
    return o ? { id: Number(o.id), qty: Number(o.orderQty ?? 1), stopPrice: o.stopPrice ?? null } : null;
  }

  /**
   * Fills on one contract of one account since a time, oldest first. Fills
   * don't carry the account, so orders (which do) map them back.
   */
  async fillsSince(accountId: number, contractId: number, sinceMs: number): Promise<TvFill[]> {
    const [fills, orders] = await Promise.all([this.call("GET", "/fill/list"), this.call("GET", "/order/list")]);
    const mine = new Set((Array.isArray(orders) ? orders : []).filter((o: any) => Number(o.accountId) === accountId).map((o: any) => Number(o.id)));
    return parseFills(fills, contractId, sinceMs, mine.size ? mine : null);
  }

  /** The working take-profit (limit) leg on a contract, if any. */
  async workingTarget(accountId: number, contractId: number): Promise<{ id: number; qty: number; price: number | null } | null> {
    const rows = await this.call("GET", "/order/list");
    const o = (Array.isArray(rows) ? rows : []).find(
      (r: any) => Number(r.accountId) === accountId && Number(r.contractId) === contractId && /Working|Accepted/i.test(String(r.ordStatus)) && /Limit/i.test(String(r.orderType ?? "")),
    );
    return o ? { id: Number(o.id), qty: Number(o.orderQty ?? 1), price: o.price ?? null } : null;
  }

  /** Moves a working limit (the bracket's take-profit leg keeps its OCO link). */
  async moveTarget(orderId: number, qty: number, price: number): Promise<void> {
    await this.call("POST", "/order/modifyOrder", { orderId, orderQty: qty, orderType: "Limit", price, isAutomated: true });
  }

  async moveStop(orderId: number, qty: number, stopPrice: number): Promise<void> {
    await this.call("POST", "/order/modifyOrder", { orderId, orderQty: qty, orderType: "Stop", stopPrice, isAutomated: true });
  }

  async closePosition(accountId: number, contractId: number): Promise<void> {
    await this.call("POST", "/order/liquidatePosition", { accountId, contractId, admin: false });
  }
}

/** Round a price to the contract's tick. Pure. */
export function toTick(price: number, tick: number): number {
  const r = Math.round(price / tick) * tick;
  const dp = (String(tick).split(".")[1] ?? "").length;
  return Number(r.toFixed(dp));
}

/**
 * Contracts for a 1% (or any) risk budget: floor(risk$ / (stop points × $/point)), at least 0.
 * Pure.
 */
export function contractsFor(riskUsd: number, stopPoints: number, pointValue: number, maxQty: number): number {
  if (!(riskUsd > 0) || !(stopPoints > 0) || !(pointValue > 0)) return 0;
  return Math.max(0, Math.min(maxQty, Math.floor(riskUsd / (stopPoints * pointValue) + 1e-9)));
}
