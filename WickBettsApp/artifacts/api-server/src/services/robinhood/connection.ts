// Robinhood Agentic Trading: OAuth to Robinhood's MCP server and a minimal
// MCP client. Only the official route (agent.robinhood.com/mcp/trading); the
// private app API (robin_stocks & co.) violates Robinhood's customer agreement.
//
// OAuth (discovered from the server's metadata; constants are fallbacks):
//   resource  https://agent.robinhood.com/mcp/trading
//   authorize https://robinhood.com/oauth            (PKCE S256)
//   token     https://api.robinhood.com/oauth2/token/ (public client, auth method "none")
//   register  https://agent.robinhood.com/oauth/trading/register (dynamic client registration)
// The trades happen in the user's separate Agentic account, funded only with
// what they set aside for the agent.

import { createHash, randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { db, brokerConnectionsTable, type BrokerConnection } from "../../lib/db.js";
import { decryptSecret, encryptSecret } from "../../lib/secretBox.js";
import { logger } from "../../lib/logger.js";
import { friendlyTokenError } from "./pasteBack.js";

export const RH_MCP_URL = "https://agent.robinhood.com/mcp/trading";
const ROW = "robinhood";

interface AuthMeta {
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint: string;
}
const FALLBACK_META: AuthMeta = {
  authorization_endpoint: "https://robinhood.com/oauth",
  token_endpoint: "https://api.robinhood.com/oauth2/token/",
  registration_endpoint: "https://agent.robinhood.com/oauth/trading/register",
};
let metaCache: { at: number; meta: AuthMeta } | null = null;

async function authMeta(): Promise<AuthMeta> {
  if (metaCache && Date.now() - metaCache.at < 6 * 3_600_000) return metaCache.meta;
  try {
    const res = await fetch("https://agent.robinhood.com/.well-known/oauth-authorization-server/mcp/trading", { signal: AbortSignal.timeout(10_000) });
    const j = (await res.json()) as Partial<AuthMeta>;
    if (j.authorization_endpoint && j.token_endpoint && j.registration_endpoint) {
      metaCache = { at: Date.now(), meta: j as AuthMeta };
      return metaCache.meta;
    }
  } catch {
    /* fallback */
  }
  return FALLBACK_META;
}

export function rhRedirectUri(): string | null {
  const explicit = process.env.ROBINHOOD_OAUTH_REDIRECT_URI?.trim();
  if (explicit) return explicit;
  const domain = process.env.RAILWAY_PUBLIC_DOMAIN?.trim();
  return domain ? `https://${domain}/api/admin/robinhood/oauth/callback` : null;
}

// ── PKCE (pure) ─────────────────────────────────────────────────────────────

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(48).toString("base64url");
  return { verifier, challenge: challengeFor(verifier) };
}
export function challengeFor(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

export function authorizeUrl(meta: Pick<AuthMeta, "authorization_endpoint">, clientId: string, redirectUri: string, state: string, challenge: string): string {
  const q = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    scope: "internal",
    resource: RH_MCP_URL,
  });
  return `${meta.authorization_endpoint}?${q.toString()}`;
}

// ── Stored connection ───────────────────────────────────────────────────────

export interface RhTokens {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number;
  /** The client the token was issued to (web or paste-back): refreshes must use the same one. */
  clientId?: string;
}

/**
 * Which Robinhood sign-in: the owner's ("robinhood", used by the bots) or a member's own
 * ("robinhood:user:<id>"). Each member's sign-in is stored and refreshed apart, so one customer never
 * overwrites another. The registered OAuth clients are the app's and stay on the owner's row.
 */
export type RhKey = string;
export const OWNER: RhKey = ROW;
export const memberKey = (userId: string | number): RhKey => `${ROW}:user:${userId}`;

export async function loadConnection(key: RhKey = OWNER): Promise<BrokerConnection> {
  const [row] = await db.select().from(brokerConnectionsTable).where(eq(brokerConnectionsTable.id, key));
  if (row) return row;
  await db.insert(brokerConnectionsTable).values({ id: key }).onConflictDoNothing();
  const [fresh] = await db.select().from(brokerConnectionsTable).where(eq(brokerConnectionsTable.id, key));
  return fresh;
}

async function saveConnection(patch: Partial<BrokerConnection>, key: RhKey = OWNER): Promise<void> {
  await loadConnection(key);
  await db.update(brokerConnectionsTable).set({ ...patch, updatedAt: new Date() }).where(eq(brokerConnectionsTable.id, key));
}

/**
 * Paste-back sign-in: Robinhood only finishes sign-ins for apps it has approved for agent access,
 * and desktop agents (Claude Code, Cursor) sign in through a localhost address. Robinhood sends the
 * browser there; the page won't load, and you paste its address back into WickBetts.
 */
export function rhLocalRedirectUri(): string {
  return process.env.ROBINHOOD_LOCAL_REDIRECT_URI?.trim() || "http://localhost:8976/callback";
}

type SavedClients = Record<string, string>; // redirect URI → client id

function savedClients(raw: string | null | undefined): SavedClients {
  if (!raw) return {};
  try {
    const j = JSON.parse(raw);
    if (j && typeof j.id === "string" && typeof j.redirectUri === "string") return { [j.redirectUri]: j.id }; // old single-client shape
    return j && typeof j === "object" ? (j as SavedClients) : {};
  } catch {
    return {};
  }
}

/** Registers our app with Robinhood's auth server once per redirect address (dynamic client registration). */
async function clientId(redirectUri: string): Promise<string> {
  const row = await loadConnection();
  const clients = savedClients(row.clientId);
  if (clients[redirectUri]) return clients[redirectUri]!;
  const meta = await authMeta();
  const res = await fetch(meta.registration_endpoint, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({
      client_name: "WickBetts Options Agent",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      scope: "internal",
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const j: any = await res.json().catch(() => null);
  if (!res.ok || !j?.client_id) throw new Error(`Robinhood client registration failed (${res.status}): ${JSON.stringify(j).slice(0, 160)}`);
  await saveConnection({ clientId: JSON.stringify({ ...clients, [redirectUri]: j.client_id }) });
  return j.client_id;
}

const pending = new Map<string, { verifier: string; at: number; redirectUri: string; key: RhKey }>();

/** Starts "Connect Robinhood": returns the URL of Robinhood's sign-in page. `paste` uses the localhost address. */
export async function startConnect(mode: "web" | "paste" = "web", key: RhKey = OWNER): Promise<string> {
  const redirectUri = mode === "paste" ? rhLocalRedirectUri() : rhRedirectUri();
  if (!redirectUri) throw new Error("No public URL for the callback: set ROBINHOOD_OAUTH_REDIRECT_URI (or RAILWAY_PUBLIC_DOMAIN).");
  const id = await clientId(redirectUri);
  const meta = await authMeta();
  const { verifier, challenge } = pkcePair();
  const state = randomBytes(18).toString("base64url");
  for (const [k, v] of pending) if (Date.now() - v.at > 15 * 60_000) pending.delete(k);
  pending.set(state, { verifier, at: Date.now(), redirectUri, key });
  return authorizeUrl(meta, id, redirectUri, state, challenge);
}

async function tokenRequest(form: Record<string, string>): Promise<RhTokens> {
  const meta = await authMeta();
  const res = await fetch(meta.token_endpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(form),
    signal: AbortSignal.timeout(15_000),
  });
  const j: any = await res.json().catch(() => null);
  const friendly = form.grant_type === "authorization_code" ? friendlyTokenError(j?.error) : null;
  if (!res.ok && friendly) throw new Error(friendly);
  if (!res.ok || !j?.access_token) throw new Error(`Robinhood token request failed (${res.status}): ${j?.error_description ?? j?.error ?? "no token"}`);
  return { accessToken: j.access_token, refreshToken: j.refresh_token ?? null, expiresAt: Date.now() + (Number(j.expires_in) || 3600) * 1000 };
}

/** Finishes the sign-in from the callback. */
export async function finishConnect(state: string, code: string, expectKey?: RhKey): Promise<RhKey> {
  const p = pending.get(state);
  if (p && expectKey !== undefined && p.key !== expectKey) throw new Error("That sign-in link belongs to another account. Start Connect Robinhood again.");
  pending.delete(state);
  if (!p || Date.now() - p.at > 15 * 60_000) throw new Error("This sign-in link expired. Start Connect Robinhood again from the app.");
  const redirectUri = p.redirectUri;
  const id = await clientId(redirectUri);
  const t = await tokenRequest({ grant_type: "authorization_code", code, redirect_uri: redirectUri, client_id: id, code_verifier: p.verifier, resource: RH_MCP_URL });
  await saveConnection({ tokenCiphertext: encryptSecret(JSON.stringify({ ...t, clientId: id })), connectedAt: new Date(), lastError: null }, p.key);
  return p.key;
}

export async function disconnect(key: RhKey = OWNER): Promise<void> {
  await saveConnection({ tokenCiphertext: null, connectedAt: null, lastError: null, tools: null }, key);
}

/** A valid access token (refreshed when needed), or null when not connected. */
export async function accessToken(key: RhKey = OWNER): Promise<string | null> {
  const row = await loadConnection(key);
  if (!row.tokenCiphertext) return null;
  let t: RhTokens;
  try {
    t = JSON.parse(decryptSecret(row.tokenCiphertext));
  } catch {
    return null;
  }
  if (Date.now() < t.expiresAt - 2 * 60_000) return t.accessToken;
  if (!t.refreshToken) {
    await saveConnection({ lastError: "Robinhood sign-in expired: connect again" }, key);
    return null;
  }
  try {
    const id = t.clientId ?? (await clientId(rhRedirectUri()!));
    const next = await tokenRequest({ grant_type: "refresh_token", refresh_token: t.refreshToken, client_id: id, resource: RH_MCP_URL });
    if (!next.refreshToken) next.refreshToken = t.refreshToken;
    next.clientId = id;
    await saveConnection({ tokenCiphertext: encryptSecret(JSON.stringify(next)), lastError: null }, key);
    return next.accessToken;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.warn(`[robinhood] token refresh failed: ${msg}`);
    await saveConnection({ lastError: `Robinhood sign-in expired: connect again (${msg.slice(0, 120)})` }, key);
    return null;
  }
}

// ── Minimal MCP client (tool discovery) ─────────────────────────────────────

/** Order-changing tools: hidden from the agent unless a trade was approved (or auto mode). */
export function isOrderTool(name: string): boolean {
  // Anything that changes orders or money; reads (get/list/search/quote/review/history) stay visible.
  if (/^(get|list|search|fetch|view|read)/i.test(name)) return false;
  return /(place|submit|cancel|exercise|replace|modify|transfer|approve|decline|buy|sell|create_order)/i.test(name);
}

export async function rpc(token: string, body: unknown, session: string | null): Promise<{ json: any; session: string | null }> {
  const res = await fetch(RH_MCP_URL, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
      "MCP-Protocol-Version": "2025-06-18",
      ...(session ? { "Mcp-Session-Id": session } : {}),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  const sid = res.headers.get("mcp-session-id") ?? session;
  const text = await res.text();
  if (!res.ok) throw new Error(`Robinhood MCP ${res.status}: ${text.slice(0, 160)}`);
  // JSON or an SSE stream ("data: {...}").
  const line = text.trim().startsWith("{") ? text : text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).pop() ?? "";
  return { json: line ? JSON.parse(line) : null, session: sid };
}

/** Lists the server's tools and splits them into read tools and order tools. */
export async function discoverTools(key: RhKey = OWNER): Promise<{ read: string[]; order: string[] }> {
  const token = await accessToken(key);
  if (!token) throw new Error("Robinhood isn't connected");
  const init = await rpc(token, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "wickbetts", version: "1.0" } } }, null);
  await rpc(token, { jsonrpc: "2.0", method: "notifications/initialized" }, init.session).catch(() => undefined);
  const list = await rpc(token, { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }, init.session);
  const names: string[] = (list.json?.result?.tools ?? []).map((t: any) => String(t.name));
  const tools = { read: names.filter((n) => !isOrderTool(n)), order: names.filter(isOrderTool) };
  await saveConnection({ tools }, key);
  return tools;
}

export { parsePastedCallback } from "./pasteBack.js";
