// Pure: maps wanted arguments onto a Robinhood tool's inputSchema (agenticParse.test.ts, mcpTools.test.ts).

export interface ToolSchema {
  name: string;
  description: string;
  inputSchema: { type?: string; properties?: Record<string, { type?: string; enum?: unknown[]; description?: string }>; required?: string[] };
}

/**
 * Builds a tool's arguments: each wanted key is placed under the schema property
 * whose name matches one of its synonyms (case and _ insensitive). Values given
 * as arrays are wrapped/unwrapped to match the property's type. Throws when a
 * required property can't be filled, naming it, so nothing is sent half-built.
 */
export function argsFor(schema: ToolSchema, wanted: Record<string, unknown>, synonyms: Record<string, string[]>): Record<string, unknown> {
  const props = schema.inputSchema.properties ?? {};
  const norm = (s: string) => s.toLowerCase().replace(/[_\s-]/g, "");
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(wanted)) {
    if (value === undefined || value === null) continue;
    const names = [key, ...(synonyms[key] ?? [])].map(norm);
    const prop = Object.keys(props).find((p) => names.includes(norm(p)));
    if (!prop) continue;
    const spec = props[prop]!;
    let v: unknown = value;
    if (spec.type === "array" && !Array.isArray(v)) v = [v];
    if (spec.type !== "array" && Array.isArray(v)) v = v[0];
    if (spec.type === "string" && typeof v === "number") v = String(v);
    if ((spec.type === "number" || spec.type === "integer") && typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) v = Number(v);
    if (spec.enum && typeof v === "string") {
      const hit = spec.enum.find((e) => typeof e === "string" && norm(e) === norm(v as string));
      if (hit !== undefined) v = hit;
    }
    out[prop] = v;
  }
  const missing = (schema.inputSchema.required ?? []).filter((r) => !(r in out));
  if (missing.length) throw new Error(`Robinhood ${schema.name} needs ${missing.join(", ")}, which the stock bot doesn't fill yet`);
  return out;
}

/** Common argument names Robinhood's tools use for the same thing. */
export const SYNONYMS: Record<string, string[]> = {
  symbol: ["symbols", "ticker", "tickers", "instrument_symbol"],
  interval: ["bar_interval", "timeframe", "resolution", "granularity"],
  span: ["range", "period", "lookback", "time_range"],
  side: ["direction", "action", "order_side"],
  quantity: ["qty", "shares", "share_quantity"],
  dollarAmount: ["dollar_amount", "amount", "notional", "dollars"],
  type: ["order_type", "kind"],
  limitPrice: ["limit_price", "price"],
  timeInForce: ["time_in_force", "tif", "duration"],
  accountNumber: ["account_number", "account", "account_id"],
  orderId: ["order_id", "id"],
};

