// Pure parsers for Robinhood MCP account data (agenticParse.test.ts). Robinhood's tool output shapes
// aren't documented, so each parser looks for the fields by name anywhere in the result.

export interface AgenticAccount {
  number: string;
  label: string | null;
}

export interface OptionPosition {
  symbol: string;
  type: "call" | "put" | null;
  strike: number | null;
  expiration: string | null;
  quantity: number;
  avgPrice: number | null;
  mark: number | null;
  /** (mark − average) × 100 × quantity, when both are known. */
  pnl: number | null;
  /** Robinhood option instrument id (for quotes and orders). */
  optionId?: string | null;
  /** Live detail, filled from get_option_quotes and the underlying's price. */
  detail?: PositionDetail;
}

export interface PositionDetail {
  bid: number | null;
  ask: number | null;
  delta: number | null;
  theta: number | null;
  iv: number | null;
  openInterest: number | null;
  spot: number | null;
  /** How far out of the money, % of spot (negative = in the money). */
  otmPct: number | null;
  breakeven: number | null;
  /** Move the stock still needs to reach breakeven, % of spot (negative = past it). */
  toBreakevenPct: number | null;
  maxCost: number | null;
  /** null = unlimited (long call). */
  maxProfit: number | null;
  maxLoss: number | null;
}

/** Quote rows by instrument id from a get_option_quotes result. */
export function quotesById(data: unknown): Map<string, Record<string, unknown>> {
  const out = new Map<string, Record<string, unknown>>();
  for (const o of objects(data)) {
    const id = field(o, ["instrument_id", "option_id", "id"]);
    if (typeof id === "string" && (field(o, ["bid_price", "bid"]) !== undefined || field(o, ["ask_price", "ask"]) !== undefined)) out.set(id, o);
  }
  // instrument given as a URL (…/options/instruments/<id>/)
  for (const o of objects(data)) {
    const inst = field(o, ["instrument"]);
    const m = typeof inst === "string" ? /instruments\/([0-9a-f-]{36})/i.exec(inst) : null;
    if (m && !out.has(m[1]!)) out.set(m[1]!, o);
  }
  return out;
}

/** Everything the app shows for an open long option. Pure. */
export function positionDetail(p: OptionPosition, quote: Record<string, unknown> | null, spot: number | null): PositionDetail {
  const q = quote ?? {};
  const bid = num(field(q, ["bid_price", "bid"]));
  const ask = num(field(q, ["ask_price", "ask"]));
  const strike = p.strike;
  const avg = p.avgPrice;
  const breakeven = strike !== null && avg !== null && p.type ? Math.round((p.type === "call" ? strike + avg : strike - avg) * 100) / 100 : null;
  const pctOf = (x: number) => (spot ? Math.round((x / spot) * 10000) / 100 : null);
  const otm = strike !== null && spot && p.type ? pctOf(p.type === "call" ? strike - spot : spot - strike) : null;
  const toBe = breakeven !== null && spot && p.type ? pctOf(p.type === "call" ? breakeven - spot : spot - breakeven) : null;
  const cost = avg !== null ? Math.round(avg * 100 * p.quantity * 100) / 100 : null;
  return {
    bid,
    ask,
    delta: num(field(q, ["delta"])),
    theta: num(field(q, ["theta"])),
    iv: num(field(q, ["implied_volatility", "iv"])),
    openInterest: num(field(q, ["open_interest", "oi"])),
    spot,
    otmPct: otm,
    breakeven,
    toBreakevenPct: toBe,
    maxCost: cost,
    maxProfit: p.type === "put" && breakeven !== null ? Math.round(Math.max(0, breakeven) * 100 * p.quantity * 100) / 100 : null,
    maxLoss: cost,
  };
}

const num = (v: unknown): number | null => {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v.replace(/[$,]/g, "")))) return Number(v.replace(/[$,]/g, ""));
  if (v && typeof v === "object" && "amount" in (v as object)) return num((v as { amount: unknown }).amount);
  return null;
};

/** Arrays of objects anywhere in a value (the result itself, or under results/accounts/data…). */
function objects(v: unknown, depth = 0): Array<Record<string, unknown>> {
  if (depth > 4 || v === null || v === undefined) return [];
  if (Array.isArray(v)) return v.flatMap((x) => (x && typeof x === "object" && !Array.isArray(x) ? [x as Record<string, unknown>, ...objects(x, depth + 1)] : objects(x, depth + 1)));
  if (typeof v === "object") return Object.values(v as object).flatMap((x) => (x && typeof x === "object" && !Array.isArray(x) ? [x as Record<string, unknown>, ...objects(x, depth + 1)] : objects(x, depth + 1)));
  return [];
}

function field(o: Record<string, unknown>, names: string[]): unknown {
  const norm = (s: string) => s.toLowerCase().replace(/[_\s-]/g, "");
  const want = names.map(norm);
  for (const [k, v] of Object.entries(o)) if (want.includes(norm(k))) return v;
  return undefined;
}

/**
 * The Agentic account among Robinhood's accounts. Robinhood's get_accounts marks the account an agent
 * may trade with agentic_allowed: true (the others are read-only to agents); type or name saying
 * "agentic" is the fallback. Never the main account by default.
 */
export function findAgentic(data: unknown): AgenticAccount | null {
  const rows = [...(data && typeof data === "object" && !Array.isArray(data) ? [data as Record<string, unknown>] : []), ...objects(data)];
  for (const o of rows) {
    const number = field(o, ["account_number", "accountNumber", "number", "account_id", "id"]);
    if (typeof number !== "string" && typeof number !== "number") continue;
    if (field(o, ["agentic_allowed", "agenticAllowed"]) === true) {
      const label = field(o, ["nickname", "name", "display_name", "label", "type", "brokerage_account_type"]);
      return { number: String(number), label: typeof label === "string" ? label : null };
    }
  }
  for (const o of rows) {
    const number = field(o, ["account_number", "accountNumber", "number", "account_id", "id"]);
    if (typeof number !== "string" && typeof number !== "number") continue;
    if (field(o, ["agentic_allowed", "agenticAllowed"]) === false) continue;
    const flag = field(o, ["is_agentic", "agentic", "isAgentic"]);
    const text = Object.entries(o)
      .filter(([k, v]) => typeof v === "string" && /type|name|nickname|label|kind|category|brokerage/i.test(k))
      .map(([, v]) => String(v))
      .join(" ");
    if (flag === true || /agentic|agent/i.test(text)) {
      const label = field(o, ["nickname", "name", "display_name", "label"]);
      return { number: String(number), label: typeof label === "string" ? label : null };
    }
  }
  return null;
}

export function maskAccount(n: string | null): string | null {
  return n ? `••••${n.slice(-4)}` : null;
}

export function parsePortfolio(data: unknown): { equity: number | null; buyingPower: number | null; cash: number | null } {
  const rows = [...(data && typeof data === "object" && !Array.isArray(data) ? [data as Record<string, unknown>] : []), ...objects(data)];
  let equity: number | null = null;
  let buyingPower: number | null = null;
  let cash: number | null = null;
  for (const o of rows) {
    equity ??= num(field(o, ["equity", "total_equity", "portfolio_value", "total_value", "market_value_total", "account_value", "value"]));
    buyingPower ??= num(field(o, ["buying_power", "buyingPower", "options_buying_power", "cash_available_for_trading"]));
    cash ??= num(field(o, ["cash", "cash_balance", "withdrawable_amount", "uninvested_cash"]));
  }
  return { equity, buyingPower, cash };
}

export function parseOptionPositions(data: unknown): OptionPosition[] {
  const out: OptionPosition[] = [];
  for (const o of objects(data)) {
    const qty = num(field(o, ["quantity", "qty", "contracts"]));
    const symbol = field(o, ["chain_symbol", "underlying_symbol", "underlying", "symbol", "ticker"]);
    if (qty === null || qty === 0 || typeof symbol !== "string") continue;
    const t = String(field(o, ["option_type", "type", "call_put", "right"]) ?? "").toLowerCase();
    const avgRaw = num(field(o, ["average_price", "avg_price", "average_open_price", "cost_basis_per_contract", "average_cost"]));
    const mark = num(field(o, ["mark_price", "mark", "adjusted_mark_price", "current_price", "last_price"]));
    // Robinhood quotes option average price per contract (×100) in some places and per share in others.
    const avg = avgRaw !== null && mark !== null && avgRaw > mark * 20 ? avgRaw / 100 : avgRaw;
    const side = String(field(o, ["position_type", "side", "direction"]) ?? "long").toLowerCase();
    const sign = side.includes("short") ? -1 : 1;
    out.push({
      symbol,
      type: t.startsWith("c") ? "call" : t.startsWith("p") ? "put" : null,
      strike: num(field(o, ["strike_price", "strike"])),
      expiration: (() => {
        const e = field(o, ["expiration_date", "expiration", "expiry"]);
        return typeof e === "string" ? e.slice(0, 10) : null;
      })(),
      quantity: Math.abs(qty),
      avgPrice: avg,
      mark,
      pnl: avg !== null && mark !== null ? Math.round(sign * (mark - avg) * 100 * Math.abs(qty) * 100) / 100 : null,
      optionId: (() => {
        const id = field(o, ["option_id", "instrument_id"]);
        if (typeof id === "string") return id;
        const inst = field(o, ["option", "instrument"]);
        const m = typeof inst === "string" ? /instruments\/([0-9a-f-]{36})/i.exec(inst) : null;
        return m ? m[1]! : null;
      })(),
    });
  }
  return out;
}

/** The first tool name matching the patterns, in pattern order. */
export function pickTool(names: string[], patterns: RegExp[]): string | null {
  for (const p of patterns) {
    const hit = names.find((n) => p.test(n));
    if (hit) return hit;
  }
  return null;
}
