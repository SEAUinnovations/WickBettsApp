// Minimal TradeLocker REST client (GenesisFX Markets runs on TradeLocker).
// Docs: https://public-api.tradelocker.com
//
// Endpoints used (all under {env}.tradelocker.com/backend-api):
//   POST   /auth/jwt/token                    { email, password, server }
//   POST   /auth/jwt/refresh                  { refreshToken }
//   GET    /auth/jwt/all-accounts             → accounts[]
//   GET    /trade/config                      → column ids for positions/state arrays
//   GET    /trade/accounts/{id}/instruments   → d.instruments[] with routes
//   GET    /trade/accounts/{id}/state         → d.accountDetailsData (array)
//   GET    /trade/accounts/{id}/positions     → d.positions (arrays)
//   GET    /trade/history                     → d.barDetails[{t,o,h,l,c,v}]
//   GET    /trade/quotes                      → d.{ap,bp}
//   POST   /trade/accounts/{id}/orders        market order with absolute SL/TP
//   DELETE /trade/accounts/{id}/positions     close all
// Trade endpoints need the `accNum` header. Positions and account state come
// back as positional arrays whose column order is defined by /trade/config,
// so this client maps them by column id rather than by index.

import { DEFAULT_ORDER_HISTORY_COLUMNS, parseHistoryRow, type HistoryOrder } from "./fills.js";
import type { Bar, Side } from "./strategy.js";
import { ALLOWED_SYMBOLS, canonicalSymbol, matchBrokerName, type CanonSymbol } from "./symbols.js";
import { oandaBars } from "./oanda.js";
import { developerKey, streamsHub } from "./streams.js";

export type TlEnvironment = "demo" | "live";

export interface TlCredentials {
  environment: TlEnvironment;
  server: string;
  email: string;
  password: string;
}

/** Tokens saved across restarts so a deploy doesn't cost a fresh login. */
export interface TlSession {
  accessToken: string;
  refreshToken: string | null;
  fetchedAt: number;
}

export interface TlAccount {
  id: string;
  accNum: string;
  name: string;
  currency: string | null;
  balance: number | null;
}

export interface TlInstrument {
  tradableInstrumentId: number;
  name: string;
  infoRouteId: number;
  tradeRouteId: number;
}

export interface TlInstrumentSpecs {
  /** Units per 1.00 lot, if the broker reported it. */
  contractSize: number | null;
  minLot: number | null;
  lotStep: number | null;
  quoteCurrency: string | null;
  /** Raw response, so the admin screen can show what was detected. */
  raw: Record<string, unknown>;
}

export interface TlPosition {
  id: string;
  tradableInstrumentId: number;
  side: string;
  qty: number;
  avgPrice: number;
  unrealizedPl: number | null;
  /**
   * Whether the broker holds a stop-loss order on this position: true / false
   * from REST (stopLossId column), null when unknown (stream rows don't say).
   */
  hasStop?: boolean | null;
  raw: Record<string, unknown>;
}

/** true / false from a positions row's stopLossId; null when the column isn't there. */
export function stopFromRow(r: Record<string, unknown>): boolean | null {
  if (!("stopLossId" in r)) return null;
  const v = r.stopLossId;
  return !(v === null || v === undefined || v === "" || v === 0 || v === "0");
}

export class TradeLockerError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "TradeLockerError";
  }
}

const REQUEST_TIMEOUT_MS = 15_000;

// ── Rate limiting ────────────────────────────────────────────────────────────
// TradeLocker sits behind Cloudflare, which bans an IP for a while (error
// 1015, HTTP 429) when it sends too many requests. Every request from this
// server to a TradeLocker host goes through one queue with a minimum gap, and
// a 429 pauses that host for everyone (Retry-After, else 1, 2, 4… up to 15
// minutes). While paused, reads are served from cache when possible.

const MIN_GAP_MS = Math.max(200, Number(process.env.TRADELOCKER_MIN_GAP_MS) || 650);
const MAX_COOLDOWN_MS = 15 * 60_000;

/** Requests per minute per host before reads fall back to cached data. */
const SOFT_PER_MIN = Math.max(10, Number(process.env.TRADELOCKER_SOFT_PER_MIN) || 20);

interface HostGate {
  /** Request times in the last minute. */
  recent: number[];
  next: number;
  chain: Promise<void>;
  cooldownUntil: number;
  strikes: number;
  lastOkAt: number;
}
const gates = new Map<string, HostGate>();

function gateFor(host: string): HostGate {
  let g = gates.get(host);
  if (!g) {
    g = { recent: [], next: 0, chain: Promise.resolve(), cooldownUntil: 0, strikes: 0, lastOkAt: 0 };
    gates.set(host, g);
  }
  return g;
}

/** Waits for this host's turn (one request every MIN_GAP_MS). */
function takeTurn(g: HostGate): Promise<void> {
  const turn = g.chain.then(async () => {
    const wait = g.next - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    g.next = Date.now() + MIN_GAP_MS;
    g.recent.push(Date.now());
  });
  g.chain = turn.catch(() => undefined);
  return turn;
}

function noteRateLimited(g: HostGate, retryAfter: string | null): number {
  g.strikes = Date.now() - g.lastOkAt > 30 * 60_000 ? 1 : g.strikes + 1;
  const ra = Number(retryAfter);
  const ms = Number.isFinite(ra) && ra > 0 ? ra * 1000 : Math.min(MAX_COOLDOWN_MS, 60_000 * 2 ** (g.strikes - 1));
  g.cooldownUntil = Math.max(g.cooldownUntil, Date.now() + ms);
  return ms;
}

/** True when this host has used most of its per-minute budget: reads should use cache. */
function busyHost(host: string): boolean {
  const g = gates.get(host);
  if (!g) return false;
  const now = Date.now();
  g.recent = g.recent.filter((t) => now - t < 60_000);
  return g.recent.length >= SOFT_PER_MIN;
}

/** When requests to this environment's host are paused by a rate limit (ms epoch), else null. */
export function tradeLockerCooldown(env: TlEnvironment): number | null {
  const g = gates.get(new URL(baseUrl(env)).host);
  return g && g.cooldownUntil > Date.now() ? g.cooldownUntil : null;
}

/** How long cached GET responses stay fresh, by endpoint. 0 = never cache. */
function cacheTtlMs(path: string, query?: Record<string, string | number>): number {
  if (path.endsWith("/state")) return 30_000;
  if (path.endsWith("/positions")) return 12_000;
  if (path === "/trade/quotes") return 3_000;
  if (path === "/auth/jwt/all-accounts") return 60_000;
  if (path === "/trade/history") {
    // Only recent windows (the live chart and the bot's ticks) are worth caching. Old ranges
    // fetched for grading are huge (up to 15,000 bars) and never asked for twice: caching them
    // held gigabytes and crashed the server (Dec 14).
    const to = Number(query?.to ?? 0);
    if (!Number.isFinite(to) || to < Date.now() - 15 * 60_000) return 0;
    const from = Number(query?.from ?? 0);
    if (Number.isFinite(from) && from > 0 && to - from > 3 * 86_400_000) return 0;
    return historyTtlMs(String(query?.resolution ?? ""));
  }
  return 0;
}

/** Bars kept per market and timeframe for live reads (getBars). */
const RECENT_BARS = 900;
/** Markets × timeframes kept (16 markets × 6 timeframes fits). */
const RECENT_KEYS_MAX = 120;

/** Bar length of a TradeLocker resolution ("5m", "1H", "1D"…), or null. */
function resolutionMs(resolution: string): number | null {
  const m = /^(\d+)([mHDW])$/.exec(resolution);
  if (!m) return null;
  return Number(m[1]) * (m[2] === "m" ? 60_000 : m[2] === "H" ? 3_600_000 : m[2] === "D" ? 86_400_000 : 604_800_000);
}

/** Most cached GET responses kept per client; expired ones are dropped first. */
const GET_CACHE_MAX = 150;

function historyTtlMs(resolution: string): number {
  const m = /^(\d+)([mHDW])$/.exec(resolution);
  if (!m) return 30_000;
  const unit = m[2] === "m" ? 60_000 : m[2] === "H" ? 3_600_000 : m[2] === "D" ? 86_400_000 : 604_800_000;
  return Math.max(20_000, Math.min(300_000, (Number(m[1]) * unit) / 4));
}

export function baseUrl(env: TlEnvironment): string {
  return `https://${env === "live" ? "live" : "demo"}.tradelocker.com/backend-api`;
}

export class TradeLockerClient {
  private accessToken: string | null = null;
  private refreshToken: string | null = null;
  private tokenFetchedAt = 0;
  private config: Record<string, unknown> | null = null;
  private instrumentCache = new Map<string, TlInstrument[]>();
  private getCache = new Map<string, { at: number; val: unknown }>();
  private getInflight = new Map<string, Promise<unknown>>();

  private onSession: ((s: TlSession) => void) | null = null;

  constructor(private readonly creds: TlCredentials) {}

  /** Reuse tokens from before a restart; `save` is called whenever new tokens arrive. */
  useSession(session: TlSession | null, save: (s: TlSession) => void): void {
    if (session?.accessToken && Date.now() - session.fetchedAt < 6 * 3_600_000) {
      this.accessToken = session.accessToken;
      this.refreshToken = session.refreshToken;
      this.tokenFetchedAt = session.fetchedAt;
    }
    this.onSession = save;
  }

  get environment(): TlEnvironment {
    return this.creds.environment;
  }

  // ── Auth ─────────────────────────────────────────────────────────────────

  async login(): Promise<void> {
    const json = await this.raw("POST", "/auth/jwt/token", {
      body: { email: this.creds.email, password: this.creds.password, server: this.creds.server },
      auth: false,
    });
    this.setTokens(json);
  }

  /**
   * One Streams API token per account of this login. TradeLocker support asks
   * for the developer key on this call too, like every other; if it's ever
   * refused with the key, retry once without it.
   */
  async fetchAccountTokens(): Promise<{ accessToken: string; expireDate: string; accountId?: string }[]> {
    const body = { email: this.creds.email, password: this.creds.password, server: this.creds.server };
    let json: any;
    try {
      json = await this.raw("POST", "/auth/jwt/accounts/tokens", { body, auth: false });
    } catch (err) {
      json = await this.raw("POST", "/auth/jwt/accounts/tokens", { body, auth: false, noDeveloperKey: true }).catch(() => {
        throw err;
      });
    }
    return Array.isArray(json?.data) ? json.data : [];
  }

  /** Push account state and positions over the Streams API when a developer key is set. */
  enableStream(): void {
    if (!developerKey()) return;
    streamsHub.register(`${this.creds.environment}|${this.creds.server}|${this.creds.email}`, {
      fetchTokens: () => this.fetchAccountTokens(),
    });
  }

  private setTokens(json: any) {
    if (!json?.accessToken) throw new TradeLockerError("TradeLocker login returned no access token");
    this.accessToken = json.accessToken;
    this.refreshToken = json.refreshToken ?? null;
    this.tokenFetchedAt = Date.now();
    try {
      this.onSession?.({ accessToken: this.accessToken!, refreshToken: this.refreshToken, fetchedAt: this.tokenFetchedAt });
    } catch {
      /* saving is best effort */
    }
  }

  /** Refresh every ~20 minutes; fall back to a full login if refresh fails. */
  private async ensureToken(): Promise<void> {
    if (!this.accessToken) return this.login();
    if (Date.now() - this.tokenFetchedAt < 20 * 60_000) return;
    if (this.refreshToken) {
      try {
        const json = await this.raw("POST", "/auth/jwt/refresh", {
          body: { refreshToken: this.refreshToken },
          auth: false,
        });
        this.setTokens(json);
        return;
      } catch {
        /* fall through to full login */
      }
    }
    await this.login();
  }

  /** Drops cached account state, positions and the account list, so the next read asks the broker. */
  forgetAccountCache(): void {
    for (const k of [...this.getCache.keys()]) {
      if (k.includes("/state|") || k.includes("/positions|") || k.startsWith("/auth/jwt/all-accounts|")) this.getCache.delete(k);
    }
  }

  async listAccounts(): Promise<TlAccount[]> {
    const json = await this.call("GET", "/auth/jwt/all-accounts");
    const accounts: any[] = json?.accounts ?? [];
    return accounts.map((a) => ({
      id: String(a.id),
      accNum: String(a.accNum),
      name: String(a.name ?? a.id),
      currency: a.currency ?? null,
      balance: toNum(a.accountBalance),
    }));
  }

  // ── Account data ─────────────────────────────────────────────────────────

  private async getConfig(accNum: string): Promise<Record<string, unknown>> {
    if (!this.config) {
      const json = await this.call("GET", "/trade/config", { accNum });
      this.config = (json?.d ?? json) as Record<string, unknown>;
    }
    return this.config;
  }

  private async columns(accNum: string, key: string): Promise<string[]> {
    const cfg = (await this.getConfig(accNum)) as any;
    const cols: any[] = cfg?.[key]?.columns ?? [];
    return cols.map((c) => String(c.id));
  }

  async getInstruments(accountId: string, accNum: string): Promise<TlInstrument[]> {
    const cached = this.instrumentCache.get(accountId);
    if (cached) return cached;
    const json = await this.call("GET", `/trade/accounts/${accountId}/instruments`, { accNum });
    const list: any[] = json?.d?.instruments ?? [];
    const out: TlInstrument[] = [];
    for (const ins of list) {
      const routes: any[] = ins.routes ?? [];
      const info = routes.find((r) => r.type === "INFO");
      const trade = routes.find((r) => r.type === "TRADE");
      if (!info || !trade) continue;
      out.push({
        tradableInstrumentId: Number(ins.tradableInstrumentId),
        name: String(ins.name),
        infoRouteId: Number(info.id),
        tradeRouteId: Number(trade.id),
      });
    }
    this.instrumentCache.set(accountId, out);
    return out;
  }

  async findInstrument(accountId: string, accNum: string, symbol: string): Promise<TlInstrument | null> {
    const list = await this.getInstruments(accountId, accNum);
    const want = symbol.toUpperCase().replace(/[^A-Z0-9]/g, "");
    return (
      list.find((i) => i.name.toUpperCase() === symbol.toUpperCase()) ??
      list.find((i) => i.name.toUpperCase().replace(/[^A-Z0-9]/g, "") === want) ??
      null
    );
  }

  /** Finds a canonical symbol (NAS100, XAUUSD…) under whatever name this broker uses. */
  async findCanonical(accountId: string, accNum: string, sym: CanonSymbol): Promise<TlInstrument | null> {
    const list = await this.getInstruments(accountId, accNum);
    const name = matchBrokerName(sym, list.map((i) => i.name));
    return name ? (list.find((i) => i.name === name) ?? null) : null;
  }

  private specCache = new Map<number, TlInstrumentSpecs>();

  /**
   * Lot size, lot step, minimum order and quote currency from
   * /trade/instruments/{id}. TradeLocker doesn't publish the field names,
   * so this tries the common ones and returns nulls for anything missing;
   * callers fall back to the configured values.
   */
  async getInstrumentSpecs(accNum: string, ins: TlInstrument): Promise<TlInstrumentSpecs> {
    const hit = this.specCache.get(ins.tradableInstrumentId);
    if (hit) return hit;
    const json = await this.call("GET", `/trade/instruments/${ins.tradableInstrumentId}`, {
      accNum,
      query: { routeId: ins.tradeRouteId },
    });
    const raw = (json?.d ?? json ?? {}) as Record<string, unknown>;
    const n = (keys: string[]) => {
      const v = toNum(pick(raw, keys));
      return v !== null && v > 0 ? v : null;
    };
    const ccy = pick(raw, ["quotingCurrency", "quoteCurrency", "currency"]);
    const specs: TlInstrumentSpecs = {
      contractSize: n(["contractSize", "lotSize", "contractMultiplier"]),
      minLot: n(["minOrderSize", "minQty", "minLot"]),
      lotStep: n(["lotStep", "qtyStep", "stepSize"]),
      quoteCurrency: typeof ccy === "string" && /^[A-Za-z]{3}$/.test(ccy) ? ccy.toUpperCase() : null,
      raw,
    };
    this.specCache.set(ins.tradableInstrumentId, specs);
    return specs;
  }

  /**
   * Account state mapped by the config's column ids. Equity is
   * `projectedBalance` (balance + open P&L) when present, else `balance`.
   */
  async getAccountState(accountId: string, accNum: string): Promise<{
    balance: number | null;
    equity: number | null;
    raw: Record<string, unknown>;
  }> {
    const streamed = streamsHub.account(accountId)?.status;
    if (streamed) {
      return {
        balance: streamed.balance,
        equity: streamed.equity,
        raw: { source: "stream", currency: streamed.currency, marginUsed: streamed.marginUsed, marginAvailable: streamed.marginAvailable },
      };
    }
    const [json, cols] = await Promise.all([
      this.call("GET", `/trade/accounts/${accountId}/state`, { accNum }),
      this.columns(accNum, "accountDetailsConfig"),
    ]);
    const values: unknown[] = json?.d?.accountDetailsData ?? [];
    const raw = zip(cols, values);
    const balance = toNum(pick(raw, ["balance"]));
    const equity = toNum(pick(raw, ["projectedBalance", "equity"])) ?? balance;
    return { balance, equity, raw };
  }

  /** `fresh`: skip the stream (right after placing an order, before its push arrives). */
  async getPositions(accountId: string, accNum: string, opts: { fresh?: boolean } = {}): Promise<TlPosition[]> {
    const fromStream = opts.fresh ? null : await this.streamPositions(accountId, accNum);
    if (fromStream) return fromStream;
    const [json, cols] = await Promise.all([
      this.call("GET", `/trade/accounts/${accountId}/positions`, { accNum }),
      this.columns(accNum, "positionsConfig"),
    ]);
    const rows: unknown[][] = json?.d?.positions ?? [];
    return rows.map((row) => {
      const r = zip(cols, row);
      return {
        id: String(pick(r, ["id"]) ?? ""),
        tradableInstrumentId: Number(pick(r, ["tradableInstrumentId"])),
        side: String(pick(r, ["side"]) ?? ""),
        qty: toNum(pick(r, ["qty"])) ?? 0,
        avgPrice: toNum(pick(r, ["avgPrice"])) ?? 0,
        unrealizedPl: toNum(pick(r, ["unrealizedPl"])),
        hasStop: stopFromRow(r),
        raw: r,
      };
    });
  }

  /**
   * Final orders (filled, cancelled, rejected) between from and to (ms UTC):
   * GET /trade/accounts/{id}/ordersHistory. Columns from ordersHistoryConfig
   * (docs' order when the config doesn't list them). Used for real fills.
   */
  /**
   * Working orders (incl. each position's stop-loss and take-profit orders):
   * GET /trade/accounts/{id}/orders. Columns from ordersConfig (docs' order when missing).
   */
  async getOpenOrders(accountId: string, accNum: string): Promise<HistoryOrder[]> {
    const [json, cfgCols] = await Promise.all([
      this.call("GET", `/trade/accounts/${accountId}/orders`, { accNum }),
      this.columns(accNum, "ordersConfig").catch(() => [] as string[]),
    ]);
    const cols = cfgCols.length ? cfgCols : DEFAULT_ORDER_HISTORY_COLUMNS;
    const rows: unknown[][] = json?.d?.orders ?? [];
    return rows.filter(Array.isArray).map((row) => parseHistoryRow(cols, row));
  }

  async getOrdersHistory(accountId: string, accNum: string, range: { from: number; to: number }): Promise<HistoryOrder[]> {
    const [json, cfgCols] = await Promise.all([
      this.call("GET", `/trade/accounts/${accountId}/ordersHistory`, { accNum, query: { from: Math.floor(range.from), to: Math.ceil(range.to) } }),
      this.columns(accNum, "ordersHistoryConfig").catch(() => [] as string[]),
    ]);
    const cols = cfgCols.length ? cfgCols : DEFAULT_ORDER_HISTORY_COLUMNS;
    const rows: unknown[][] = json?.d?.ordersHistory ?? [];
    return rows.filter(Array.isArray).map((row) => parseHistoryRow(cols, row));
  }

  /** Positions from the stream, mapped to instrument ids; null → use REST. */
  private async streamPositions(accountId: string, accNum: string): Promise<TlPosition[] | null> {
    const acct = streamsHub.account(accountId);
    if (!acct) return null;
    if (acct.positions.size === 0) return [];
    let instruments: TlInstrument[];
    try {
      instruments = await this.getInstruments(accountId, accNum);
    } catch {
      return null;
    }
    const out: TlPosition[] = [];
    for (const p of acct.positions.values()) {
      const ins = instruments.find((i) => i.name === p.instrument) ?? instruments.find((i) => i.name.toUpperCase() === p.instrument.toUpperCase());
      if (!ins) return null; // unknown name: let REST answer
      out.push({
        id: p.positionId,
        tradableInstrumentId: ins.tradableInstrumentId,
        side: p.side,
        qty: p.lots,
        avgPrice: p.openPrice,
        unrealizedPl: acct.status?.pnl.get(p.positionId) ?? null,
        raw: { source: "stream", instrument: p.instrument },
      });
    }
    return out;
  }

  // ── Market data ──────────────────────────────────────────────────────────

  /**
   * Bars for a window. Recent windows (ending now, at most RECENT_BARS long) come
   * from one shared fetch per market and timeframe: every lane, the trend check and
   * the trailing logic slice the same last RECENT_BARS bars, refreshed once per
   * cache bucket. Before (Dec 16) each lane asked for its own window length, and
   * windows over 3 days aren't cached, so 133 demo lanes meant a history request
   * each per pass and TradeLocker's rate limit. Long grading ranges go straight through.
   */
  async getBars(
    accNum: string,
    ins: TlInstrument,
    resolution: string,
    fromMs: number,
    toMs: number,
  ): Promise<Bar[]> {
    const barMs = resolutionMs(resolution);
    const bucket = historyTtlMs(resolution);
    const recent = barMs !== null && toMs >= Date.now() - 15 * 60_000 && toMs - fromMs <= RECENT_BARS * barMs;
    if (!recent) return this.fetchBars(accNum, ins, resolution, fromMs, toMs);
    const to = Math.ceil(toMs / bucket) * bucket;
    const key = `${accNum}|${ins.tradableInstrumentId}|${ins.infoRouteId}|${resolution}`;
    const hit = this.recentBars.get(key);
    let bars: Bar[];
    if (hit && hit.to === to) bars = await hit.bars;
    else {
      const p = this.fetchBars(accNum, ins, resolution, to - RECENT_BARS * barMs!, to);
      this.recentBars.set(key, { to, bars: p });
      try {
        bars = await p;
      } catch (err) {
        // Don't keep a failed fetch: the next caller retries (or falls back to OANDA inside).
        if (this.recentBars.get(key)?.bars === p) this.recentBars.delete(key);
        throw err;
      }
      if (this.recentBars.size > RECENT_KEYS_MAX) this.recentBars.delete(this.recentBars.keys().next().value!);
    }
    return bars.filter((b) => b.t >= fromMs && b.t <= toMs);
  }

  private recentBars = new Map<string, { to: number; bars: Promise<Bar[]> }>();

  private async fetchBars(
    accNum: string,
    ins: TlInstrument,
    resolution: string,
    fromMs: number,
    toMs: number,
  ): Promise<Bar[]> {
    // Snap the window to the cache bucket so calls a few seconds apart share
    // one request.
    const bucket = historyTtlMs(resolution);
    const to = Math.ceil(toMs / bucket) * bucket;
    const from = Math.floor(fromMs / bucket) * bucket;
    let json: any;
    try {
      json = await this.call("GET", "/trade/history", {
      accNum,
      query: {
        tradableInstrumentId: ins.tradableInstrumentId,
        routeId: ins.infoRouteId,
        resolution,
        from,
        to,
      },
      });
    } catch (err) {
      // TradeLocker is primary; OANDA only fills in while it is paused or failing.
      const sym = canonicalSymbol(ins.name) ?? ALLOWED_SYMBOLS.find((x) => matchBrokerName(x, [ins.name]) !== null) ?? null;
      const backup = sym ? await oandaBars(sym, resolution, fromMs, toMs) : null;
      if (backup && backup.length) return backup;
      // "no_data" means no bars in that window (market closed, weekend, holiday): not a failure.
      if (/rejected: no_data/i.test(err instanceof Error ? err.message : String(err))) return [];
      throw err;
    }
    const bars: any[] = json?.d?.barDetails ?? [];
    return bars
      .map((b) => {
        const bar: Bar & { v?: number } = { t: Number(b.t), o: Number(b.o), h: Number(b.h), l: Number(b.l), c: Number(b.c) };
        const v = Number(b.v);
        if (Number.isFinite(v) && v >= 0) bar.v = v; // tick volume, for volume confluence
        return bar;
      })
      .filter((b) => [b.t, b.o, b.h, b.l, b.c].every(Number.isFinite));
  }

  /**
   * Bars over a long range, fetched in chunks so no single request exceeds
   * TradeLocker's 20,000-bar limit.
   */
  async getBarsRange(
    accNum: string,
    ins: TlInstrument,
    resolution: string,
    barMs: number,
    fromMs: number,
    toMs: number,
  ): Promise<Bar[]> {
    const chunk = barMs * 15_000;
    const seen = new Map<number, Bar>();
    for (let start = fromMs; start < toMs; start += chunk) {
      const end = Math.min(toMs, start + chunk - 1);
      const part = await this.getBars(accNum, ins, resolution, start, end);
      for (const b of part) seen.set(b.t, b);
    }
    return [...seen.values()].sort((a, b) => a.t - b.t);
  }

  async getQuote(accNum: string, ins: TlInstrument): Promise<{ ask: number; bid: number }> {
    const json = await this.call("GET", "/trade/quotes", {
      accNum,
      query: { tradableInstrumentId: ins.tradableInstrumentId, routeId: ins.infoRouteId },
    });
    const ask = toNum(json?.d?.ap);
    const bid = toNum(json?.d?.bp);
    if (ask === null || bid === null) throw new TradeLockerError("Quote unavailable");
    return { ask, bid };
  }

  // ── Trading ──────────────────────────────────────────────────────────────

  /** Market order with absolute stop loss and take profit attached. */
  async placeMarketBracket(
    accountId: string,
    accNum: string,
    ins: TlInstrument,
    side: Side,
    lots: number,
    stopLoss: number,
    takeProfit: number,
    strategyTag: string,
  ): Promise<{ orderId: string | null; response: unknown }> {
    const json = await this.call("POST", `/trade/accounts/${accountId}/orders`, {
      accNum,
      body: {
        tradableInstrumentId: ins.tradableInstrumentId,
        routeId: ins.tradeRouteId,
        side,
        qty: lots,
        type: "market",
        validity: "IOC",
        price: 0,
        stopLoss,
        stopLossType: "absolute",
        takeProfit,
        takeProfitType: "absolute",
        strategyId: strategyTag.slice(0, 31),
      },
    });
    const orderId = json?.d?.orderId ?? json?.orderId ?? null;
    return { orderId: orderId === null ? null : String(orderId), response: json };
  }

  /**
   * Move a position's stop loss and/or take profit (PATCH /trade/positions/{id}).
   * TradeLocker rejects a move to the level the position already has with
   * "Nothing to change": the broker already holds that stop, so that's a
   * success ({ unchanged: true }), not a failed protection.
   */
  async modifyPosition(accNum: string, positionId: string, levels: { stopLoss?: number; takeProfit?: number }): Promise<unknown> {
    try {
      return await this.call("PATCH", `/trade/positions/${positionId}`, { accNum, body: levels });
    } catch (err) {
      if (isNothingToChange(err)) return { unchanged: true };
      throw err;
    }
  }

  /** Close one position at market (DELETE /trade/positions/{id}; qty 0 = all of it). */
  async closePosition(accNum: string, positionId: string): Promise<unknown> {
    return this.call("DELETE", `/trade/positions/${positionId}`, { accNum, body: { qty: 0 } });
  }

  async closeAllPositions(accountId: string, accNum: string): Promise<unknown> {
    return this.call("DELETE", `/trade/accounts/${accountId}/positions`, { accNum });
  }

  // ── HTTP ─────────────────────────────────────────────────────────────────

  private async call(
    method: string,
    path: string,
    opts: { accNum?: string; query?: Record<string, string | number>; body?: unknown } = {},
  ): Promise<any> {
    const ttl = method === "GET" ? cacheTtlMs(path, opts.query) : 0;
    if (!ttl) return this.callFresh(method, path, opts);
    const key = `${path}|${opts.accNum ?? ""}|${JSON.stringify(opts.query ?? {})}`;
    const hit = this.getCache.get(key);
    if (hit && Date.now() - hit.at < ttl) return hit.val;
    // Near the per-minute budget: a recent answer (up to 5× its normal age) beats a new request.
    if (hit && Date.now() - hit.at < ttl * 5 && busyHost(new URL(baseUrl(this.creds.environment)).host)) return hit.val;
    const running = this.getInflight.get(key);
    if (running) return running;
    const p = this.callFresh(method, path, opts)
      .then((val) => {
        this.getCache.set(key, { at: Date.now(), val });
        this.pruneCache();
        return val;
      })
      .catch((err) => {
        // Rate limited: a recent answer beats none.
        if (err instanceof TradeLockerError && err.status === 429 && hit && Date.now() - hit.at < MAX_COOLDOWN_MS) return hit.val;
        throw err;
      })
      .finally(() => this.getInflight.delete(key));
    this.getInflight.set(key, p);
    return p;
  }

  /** Entries and rough size (JSON characters) of the GET cache, for the memory watch. */
  cacheStats(): { entries: number; approxChars: number } {
    let chars = 0;
    for (const v of this.getCache.values()) {
      try {
        chars += JSON.stringify(v.val)?.length ?? 0;
      } catch {
        /* skip */
      }
    }
    return { entries: this.getCache.size, approxChars: chars };
  }

  /** Drops entries past any use (5× the longest TTL), then the oldest, down to GET_CACHE_MAX. */
  private pruneCache(): void {
    const now = Date.now();
    if (this.getCache.size > GET_CACHE_MAX / 2) {
      for (const [k, v] of this.getCache) if (now - v.at > 25 * 60_000) this.getCache.delete(k);
    }
    while (this.getCache.size > GET_CACHE_MAX) this.getCache.delete(this.getCache.keys().next().value as string);
  }

  private async callFresh(
    method: string,
    path: string,
    opts: { accNum?: string; query?: Record<string, string | number>; body?: unknown },
  ): Promise<any> {
    await this.ensureToken();
    try {
      return await this.raw(method, path, { ...opts, auth: true });
    } catch (err) {
      // One retry with a fresh login on 401 (token revoked or expired early).
      if (err instanceof TradeLockerError && err.status === 401) {
        await this.login();
        return this.raw(method, path, { ...opts, auth: true });
      }
      throw err;
    }
  }

  private async raw(
    method: string,
    path: string,
    opts: { accNum?: string; query?: Record<string, string | number>; body?: unknown; auth: boolean; noDeveloperKey?: boolean },
  ): Promise<any> {
    const url = new URL(baseUrl(this.creds.environment) + path);
    const gate = gateFor(url.host);
    if (gate.cooldownUntil > Date.now()) {
      throw new TradeLockerError(
        `TradeLocker rate limit: requests paused until ${new Date(gate.cooldownUntil).toISOString().slice(11, 19)} UTC`,
        429,
      );
    }
    await takeTurn(gate);
    for (const [k, v] of Object.entries(opts.query ?? {})) url.searchParams.set(k, String(v));
    const headers: Record<string, string> = { Accept: "application/json", "User-Agent": "WickBetts-AutoTrader/1.0" };
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";
    if (opts.auth && this.accessToken) headers.Authorization = `Bearer ${this.accessToken}`;
    if (opts.accNum) headers.accNum = opts.accNum;
    // The developer key raises TradeLocker's limits for this server (not sent to the token endpoint).
    const devKey = developerKey();
    if (devKey && !opts.noDeveloperKey) headers["developer-api-key"] = devKey;

    const res = await fetch(url, {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (res.status === 429) {
      const ms = noteRateLimited(gate, res.headers.get("retry-after"));
      throw new TradeLockerError(
        `TradeLocker rate-limited this server (Cloudflare 1015); pausing all TradeLocker requests for ${Math.round(ms / 1000)}s`,
        429,
      );
    }
    gate.lastOkAt = Date.now();
    const text = await res.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* non-JSON body */
    }
    if (!res.ok) {
      const msg = json?.errmsg ?? json?.message ?? json?.error ?? text.slice(0, 200) ?? res.statusText;
      throw new TradeLockerError(`TradeLocker ${method} ${path} failed (${res.status}): ${msg}`, res.status);
    }
    // Trade endpoints wrap results as { s: "ok" | "error", d, errmsg }.
    if (json && json.s && json.s !== "ok") {
      throw new TradeLockerError(`TradeLocker ${method} ${path} rejected: ${json.errmsg ?? json.s}`);
    }
    return json;
  }
}

function zip(cols: string[], values: unknown[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  cols.forEach((c, i) => (out[c] = values[i]));
  return out;
}

function pick(r: Record<string, unknown>, keys: string[]): unknown {
  const lower = new Map(Object.keys(r).map((k) => [k.toLowerCase(), k]));
  for (const k of keys) {
    const hit = lower.get(k.toLowerCase());
    if (hit !== undefined && r[hit] !== undefined && r[hit] !== null) return r[hit];
  }
  return undefined;
}

function toNum(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
}

/** TradeLocker's reply when a modify asks for the levels the position already has. */
export function isNothingToChange(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /nothing to change/i.test(msg);
}
