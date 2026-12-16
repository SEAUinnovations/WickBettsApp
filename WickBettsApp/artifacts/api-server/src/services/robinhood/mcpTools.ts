// Calling Robinhood's MCP tools directly from code (no AI in the loop), for the
// stock bot. Each tool's argument names come from its inputSchema (tools/list),
// so argsFor() maps what we want ("symbol", "quantity", ...) onto whatever the
// tool calls them. Pure parts tested in mcpTools.test.ts.

import { accessToken, rpc } from "./connection.js";
import { argsFor, SYNONYMS, type ToolSchema } from "./mcpArgs.js";
export { argsFor, SYNONYMS, type ToolSchema };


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
 * The Agentic account's number, once agentic.ts has found it. Reads span every Robinhood account, so a
 * call that takes an account and isn't given one is pointed at the Agentic account: balances, buying
 * power, positions and orders then always describe the account the bots trade.
 */
let defaultAccount: string | null = null;
export function setDefaultAccount(n: string | null): void {
  defaultAccount = n;
}
export function defaultAccountNumber(): string | null {
  return defaultAccount;
}

/** Calls `name` with `wanted` mapped onto its schema (the Agentic account filled in when the tool takes one). */
export async function callMapped(name: string, wanted: Record<string, unknown>): Promise<unknown> {
  const schema = (await toolSchemas()).get(name);
  if (!schema) throw new Error(`Robinhood doesn't offer the ${name} tool on this connection`);
  return callTool(name, argsFor(schema, { accountNumber: defaultAccount ?? undefined, ...wanted }, SYNONYMS));
}
