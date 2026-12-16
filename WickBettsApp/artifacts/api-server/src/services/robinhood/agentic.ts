// Robinhood Agentic account: reads straight from Robinhood's MCP tools (no AI in the loop), so the
// account check and the LIVE options P&L work without Anthropic credits. Reads span every Robinhood
// account; orders are only ever placed in the Agentic account, so balances, buying power and positions
// here are always asked for that account by number. Pure parsers in agenticParse.ts (tested).

import { callTool, setDefaultAccount, toolSchemas, argsFor, SYNONYMS, type ToolSchema } from "./mcpTools.js";
import { findAgentic, maskAccount, parseOptionPositions, parsePortfolio, pickTool, type AgenticAccount, type OptionPosition } from "./agenticParse.js";

export interface AgenticStatus {
  ok: boolean;
  /** Masked, e.g. "••••4417". */
  account: string | null;
  accountNumber: string | null;
  equity: number | null;
  buyingPower: number | null;
  cash: number | null;
  positions: OptionPosition[];
  openPnl: number;
  /** What was checked and how, for the app. */
  checks: string[];
  error: string | null;
  at: string;
}

let cache: { at: number; value: AgenticStatus } | null = null;

async function call(schemas: Map<string, ToolSchema>, name: string, wanted: Record<string, unknown>): Promise<unknown> {
  const schema = schemas.get(name);
  if (!schema) throw new Error(`Robinhood doesn't offer ${name} on this connection`);
  return callTool(name, argsFor(schema, wanted, SYNONYMS));
}

/** The Agentic account and what it holds, read directly from Robinhood (cached 30 s). */
export async function agenticStatus(force = false): Promise<AgenticStatus> {
  if (!force && cache && Date.now() - cache.at < 30_000) return cache.value;
  const checks: string[] = [];
  const base: AgenticStatus = { ok: false, account: null, accountNumber: null, equity: null, buyingPower: null, cash: null, positions: [], openPnl: 0, checks, error: null, at: new Date().toISOString() };
  try {
    const schemas = await toolSchemas();
    const names = [...schemas.keys()];
    const accountsTool = pickTool(names, [/^get_accounts$/, /accounts?$/i]);
    if (!accountsTool) throw new Error("Robinhood's tools list has no accounts tool");
    const accounts = await call(schemas, accountsTool, {});
    const agentic: AgenticAccount | null = findAgentic(accounts);
    if (!agentic) {
      checks.push(`${accountsTool}: no Agentic account found among your Robinhood accounts`);
      throw new Error("No Robinhood Agentic account on this sign-in. Open one in the Robinhood app (Agentic Trading), then sign in again.");
    }
    checks.push(`${accountsTool}: Agentic account ${maskAccount(agentic.number)} found${agentic.label ? ` (${agentic.label})` : ""}`);
    setDefaultAccount(agentic.number);
    const out: AgenticStatus = { ...base, ok: true, account: maskAccount(agentic.number), accountNumber: agentic.number };
    const portfolioTool = pickTool(names, [/^get_portfolio$/, /portfolio/i, /account_?(balance|summary)/i]);
    if (portfolioTool) {
      const p = parsePortfolio(await call(schemas, portfolioTool, { accountNumber: agentic.number }));
      Object.assign(out, { equity: p.equity, buyingPower: p.buyingPower, cash: p.cash });
      checks.push(`${portfolioTool} (Agentic account): value ${p.equity ?? "?"}, buying power ${p.buyingPower ?? "?"}`);
    }
    const positionsTool = pickTool(names, [/^get_option_positions$/, /option.*position/i, /position.*option/i]);
    if (positionsTool) {
      out.positions = parseOptionPositions(await call(schemas, positionsTool, { accountNumber: agentic.number }));
      out.openPnl = Math.round(out.positions.reduce((s, p) => s + (p.pnl ?? 0), 0) * 100) / 100;
      checks.push(`${positionsTool} (Agentic account): ${out.positions.length} open option position${out.positions.length === 1 ? "" : "s"}`);
    }
    cache = { at: Date.now(), value: out };
    return out;
  } catch (err) {
    const value = { ...base, error: err instanceof Error ? err.message : String(err) };
    cache = { at: Date.now(), value };
    return value;
  }
}

/** Every tool with its required and optional arguments: what the desk can call, for checking usage. */
export async function toolCatalog(): Promise<Array<{ name: string; description: string; required: string[]; optional: string[] }>> {
  const schemas = await toolSchemas();
  return [...schemas.values()]
    .map((t) => {
      const props = Object.keys(t.inputSchema.properties ?? {});
      const req = t.inputSchema.required ?? [];
      return { name: t.name, description: t.description.slice(0, 300), required: req, optional: props.filter((p) => !req.includes(p)) };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** One tool's full description and argument schema. */
export async function toolDetail(name: string): Promise<{ name: string; description: string; inputSchema: unknown } | null> {
  const t = (await toolSchemas()).get(name);
  return t ? { name: t.name, description: t.description, inputSchema: t.inputSchema } : null;
}

/** Calls a READ tool and returns its raw output (admin diagnostics). Order tools are refused. */
export async function readTool(name: string, args: Record<string, unknown>): Promise<unknown> {
  const { isOrderTool } = await import("./connection.js");
  if (isOrderTool(name) || /^(place|review|preview|exercise|create|add|remove|update|delete|set)/i.test(name)) throw new Error(`${name} isn't a read tool`);
  return callTool(name, args);
}
