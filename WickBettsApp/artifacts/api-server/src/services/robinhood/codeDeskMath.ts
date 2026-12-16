// Pure parts of the code-run options desk (codeDeskMath.test.ts): contract parsing, limit prices,
// sizing and what Robinhood's review says. No network, no database.

export interface Occ { underlying: string; expiration: string; type: "call" | "put"; strike: number }

/** OCC symbol (SPY261219C00600000) → parts. SPXW/XSP roots keep their root as the chain symbol. */
export function parseOcc(sym: string): Occ | null {
  const m = /^([A-Z.]{1,6})(\d{2})(\d{2})(\d{2})([CP])(\d{8})$/.exec(sym.replace(/\s+/g, "").toUpperCase());
  if (!m) return null;
  return { underlying: m[1]!, expiration: `20${m[2]}-${m[3]}-${m[4]}`, type: m[5] === "C" ? "call" : "put", strike: Number(m[6]) / 1000 };
}

/** Option price tick: $0.01 under $3, $0.05 at or above (penny-pilot names quote pennies; Robinhood rounds). */
export function tick(price: number): number {
  return price < 3 ? 0.01 : 0.05;
}

/** Buy limit: a quarter of the way from mid to ask, never above the ask. Sell: a quarter from mid to bid. */
export function limitFor(side: "buy" | "sell", bid: number, ask: number): number | null {
  if (!(ask > 0) || !(bid >= 0) || ask < bid) return null;
  const mid = (bid + ask) / 2;
  const raw = side === "buy" ? Math.min(ask, mid + (ask - mid) * 0.25) : Math.max(bid, mid - (mid - bid) * 0.25);
  const t = tick(raw);
  const r = side === "buy" ? Math.ceil(raw / t - 1e-9) * t : Math.floor(raw / t + 1e-9) * t;
  return Math.round(Math.max(0.01, r) * 100) / 100;
}

/** Contracts that fit the per-trade premium cap and the buying power (0 = skip). */
export function contractsFor(limit: number, capUsd: number, buyingPower: number | null, max = 10): number {
  const per = limit * 100;
  if (!(per > 0)) return 0;
  const budget = Math.min(capUsd, buyingPower ?? capUsd);
  return Math.max(0, Math.min(max, Math.floor(budget / per)));
}

/** Spread too wide to trade: over 15% of mid (or 10 cents on cheap contracts). */
export function spreadTooWide(bid: number, ask: number): boolean {
  const mid = (bid + ask) / 2;
  return !(mid > 0) || ask - bid > Math.max(0.1, mid * 0.15);
}

/**
 * Robinhood's review_option_order answer → go or stop. Its guide: place when there's no order_checks
 * alert; customer_approval_required means the placed order goes to the Robinhood app for the owner to
 * approve or decline (the place call itself doesn't fill it).
 */
export function reviewVerdict(review: unknown): { ok: boolean; approvalInApp: boolean; why: string } {
  const r = (review && typeof review === "object" ? review : {}) as Record<string, unknown>;
  const checks = r.order_checks ?? r.orderChecks;
  const alerts = Array.isArray(checks) ? checks : checks && typeof checks === "object" ? Object.values(checks as object).flat() : [];
  const approvalInApp = r.customer_approval_required === true || r.customerApprovalRequired === true;
  if (alerts.length) {
    const text = alerts.map((a) => (a && typeof a === "object" ? String((a as Record<string, unknown>).message ?? (a as Record<string, unknown>).title ?? JSON.stringify(a)) : String(a))).join("; ");
    return { ok: false, approvalInApp, why: `Robinhood's review flagged: ${text.slice(0, 240)}` };
  }
  return { ok: true, approvalInApp, why: approvalInApp ? "review passed; Robinhood asks you to approve it in the app" : "review passed" };
}

/** First instrument id in a get_option_instruments result matching the contract. */
export function instrumentId(data: unknown, want: Occ): string | null {
  const rows: Array<Record<string, unknown>> = [];
  const walk = (v: unknown, d = 0): void => {
    if (d > 4 || !v || typeof v !== "object") return;
    if (Array.isArray(v)) return v.forEach((x) => walk(x, d + 1));
    rows.push(v as Record<string, unknown>);
    Object.values(v as object).forEach((x) => walk(x, d + 1));
  };
  walk(data);
  for (const o of rows) {
    const id = o.id ?? o.option_id;
    if (typeof id !== "string") continue;
    const strike = Number(o.strike_price ?? o.strike);
    const type = String(o.type ?? o.option_type ?? "").toLowerCase();
    const exp = String(o.expiration_date ?? o.expiration ?? "").slice(0, 10);
    if (Math.abs(strike - want.strike) < 1e-6 && type.startsWith(want.type[0]!) && exp === want.expiration) return id;
  }
  return null;
}

/** Bid and ask from a get_option_quotes result. */
export function quoteOf(data: unknown): { bid: number; ask: number } | null {
  const rows: Array<Record<string, unknown>> = [];
  const walk = (v: unknown, d = 0): void => {
    if (d > 4 || !v || typeof v !== "object") return;
    if (Array.isArray(v)) return v.forEach((x) => walk(x, d + 1));
    rows.push(v as Record<string, unknown>);
    Object.values(v as object).forEach((x) => walk(x, d + 1));
  };
  walk(data);
  for (const o of rows) {
    const bid = Number(o.bid_price ?? o.bid);
    const ask = Number(o.ask_price ?? o.ask);
    if (Number.isFinite(bid) && Number.isFinite(ask) && ask > 0) return { bid, ask };
  }
  return null;
}
