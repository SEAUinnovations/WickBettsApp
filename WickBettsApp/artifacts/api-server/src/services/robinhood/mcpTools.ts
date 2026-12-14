// Calling Robinhood's MCP tools directly from code (no AI in the loop), for the
// stock bot. Each tool's argument names come from its inputSchema (tools/list),
// so argsFor() maps what we want ("symbol", "quantity", ...) onto whatever the
// tool calls them. Pure parts tested in mcpTools.test.ts.

import { accessToken, rpc } from "./connection.js";

export interface ToolSchema {
  name: string;
  description: string;
  inputSchema: { type?: string; properties?: Record<string, { type?: string; enum?: unknown[]; description?: string }>; required?: string[] };
}

let session: { token: string; id: string | null; at: number } | null = null;
let schemas: { at: number; byName: Map<string, ToolSchema> } | null = null;
let nextId = 10;

async function openSession(): Promise<{ token: string; id: string | null }> {
  const token = await accessToken();
  if (!token) throw new Error("Robinhood isn't connected: connect it in Connect brokers");
  if (session && session.token === token && Date.now() - session.at < 10 * 60_000) return session;
  const init = await rpc(token, { jsonrpc: "2.0", id: nextId++, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "wickbetts-stocks", version: "1.0" } } }, null);
  await rpc(token, { jsonrpc: "2.0", method: "notifications/initialized" }, init.session).catch(() => undefined);
  session = { token, id: init.session, at: Date.now() };
  return session;
}

/** Every tool's schema (cached for an hour). */
export async function toolSchemas(): Promise<Map<string, ToolSchema>> {
  if (schemas && Date.now() - schemas.at < 3_600_000) return schemas.byName;
  const s = await openSession();
  const r = await rpc(s.token, { jsonrpc: "2.0", id: nextId++, method: "tools/list", params: {} }, s.id);
  const list: ToolSchema[] = (r.json?.result?.tools ?? []).map((t: any) => ({ name: String(t.name), description: String(t.description ?? ""), inputSchema: t.inputSchema ?? {} }));
  schemas = { at: Date.now(), byName: new Map(list.map((t) => [t.name, t])) };
  return schemas.byName;
}

/** Tool result → data: structured content, else the text parsed as JSON, else the text. */
export function parseToolResult(result: any): unknown {
  if (!result) return null;
  if (result.isError) {
    const text = (result.content ?? []).map((c: any) => c?.text ?? "").join(" ").trim();
    throw new Error(text || "Robinhood tool error");
  }
  if (result.structuredContent !== undefined) return result.structuredContent;
  const text = (result.content ?? []).filter((c: any) => c?.type === "text").map((c: any) => String(c.text)).join("\n").trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** Calls one tool and returns its data. */
export async function callTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  const s = await openSession();
  const r = await rpc(s.token, { jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } }, s.id);
  if (r.json?.error) {
    session = null;
    throw new Error(`Robinhood ${name}: ${r.json.error.message ?? "error"}`);
  }
  return parseToolResult(r.json?.result);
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

/** Calls `name` with `wanted` mapped onto its schema. */
export async function callMapped(name: string, wanted: Record<string, unknown>): Promise<unknown> {
  const schema = (await toolSchemas()).get(name);
  if (!schema) throw new Error(`Robinhood doesn't offer the ${name} tool on this connection`);
  return callTool(name, argsFor(schema, wanted, SYNONYMS));
}
