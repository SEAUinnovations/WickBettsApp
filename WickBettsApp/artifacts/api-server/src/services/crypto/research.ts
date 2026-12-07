// The crypto research analyst. Uses Claude with web search to:
//   1. "digest" (daily): study what profitable memecoin/crypto traders and
//      researchers say the edge is (and isn't), keeping only claims that at
//      least two independent sources support, with every source listed;
//   2. "rumor" (per candidate token, budgeted): look up what's being said
//      about a token (X, Telegram, news, DexScreener/Solscan pages) and label
//      each claim verified / unverified / false, plus red flags.
// Rumors are context for the specialist, never a reason to buy on their own;
// a "false" verdict or a scam red flag blocks the buy. Needs ANTHROPIC_API_KEY.

import { randomUUID } from "node:crypto";
import { desc, eq } from "drizzle-orm";
import { db, cryptoResearchTable } from "../../lib/db.js";
import { hasAnthropicKey, extractJson } from "../../lib/anthropic.js";
import { logger } from "../../lib/logger.js";

const API_URL = "https://api.anthropic.com/v1/messages";
const MODEL = () => process.env.ANTHROPIC_RESEARCH_MODEL || "claude-sonnet-5-5";
const RUMOR_BUDGET_PER_HOUR = Number(process.env.CRYPTO_RUMOR_CHECKS_PER_HOUR) || 8;

export interface Source {
  url: string;
  title: string;
}

interface WebAnswer {
  json: unknown;
  sources: Source[];
}

/** One Claude call with the web search tool; returns the JSON it wrote and every source it saw or cited. */
async function askWithWebSearch(system: string, user: string, maxSearches: number, maxTokens = 3000): Promise<WebAnswer> {
  const key = process.env.ANTHROPIC_API_KEY?.trim();
  if (!key) throw new Error("ANTHROPIC_API_KEY is not set");
  const res = await fetch(API_URL, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({
      model: MODEL(),
      max_tokens: maxTokens,
      system,
      tools: [{ type: "web_search_20250305", name: "web_search", max_uses: maxSearches }],
      messages: [{ role: "user", content: user }],
    }),
    signal: AbortSignal.timeout(180_000),
  });
  const body = (await res.json().catch(() => null)) as { content?: any[]; error?: { message?: string } } | null;
  if (!res.ok) throw new Error(`Claude API ${res.status}: ${body?.error?.message ?? res.statusText}`);
  const blocks = body?.content ?? [];
  const sources = new Map<string, Source>();
  for (const b of blocks) {
    if (b.type === "web_search_tool_result" && Array.isArray(b.content)) {
      for (const r of b.content) if (r?.url) sources.set(r.url, { url: r.url, title: String(r.title ?? r.url) });
    }
    for (const c of b.citations ?? []) if (c?.url) sources.set(c.url, { url: c.url, title: String(c.title ?? c.url) });
  }
  const text = blocks.filter((b) => b.type === "text").map((b) => b.text).join("");
  return { json: extractJson(text), sources: [...sources.values()] };
}

// ── Edge digest ──────────────────────────────────────────────────────────────

export interface DigestFinding {
  claim: string;
  /** How many independent sources support it. */
  support: number;
  status: "supported" | "contested" | "unsupported";
  /** What the bot should do with it. */
  rule: string;
  sources: string[];
}

const DIGEST_SYSTEM = `You are a skeptical crypto trading researcher for an automated pump.fun / Solana memecoin bot.
Research what consistently profitable memecoin and crypto traders, on-chain analysts and academic studies say creates an edge, and what reliably loses money. Cover: entry timing, smart-money / copy trading (and why leaderboard wallets are often uncopyable: insiders, bundles, snipers, wash trading), KOL calls and rumors, liquidity/holder-concentration checks, exits and position sizing, and current market regime.
Fact-check: keep a claim as "supported" only if at least two independent sources (not the same author or a repost) back it; mark "contested" if sources disagree and "unsupported" if only one marketing/affiliate source says it. Prefer data (studies, on-chain dashboards) over opinion; flag paid promotions.
Reply with JSON only: {"summary": string (3-5 sentences), "findings": [{"claim": string, "support": number, "status": "supported"|"contested"|"unsupported", "rule": string (a concrete rule for the bot, or "none"), "sources": [url]}]} with 6-12 findings.`;

let digestRunning = false;

export async function runDigest(): Promise<{ id: string } | null> {
  if (!hasAnthropicKey() || digestRunning) return null;
  digestRunning = true;
  try {
    const { json, sources } = await askWithWebSearch(DIGEST_SYSTEM, `Today is ${new Date().toISOString().slice(0, 10)}. Research and fact-check the current edge in Solana memecoin (pump.fun) trading and in copy-trading profitable wallets.`, 10, 4000);
    const j = (json ?? {}) as { summary?: string; findings?: DigestFinding[] };
    const id = randomUUID();
    await db.insert(cryptoResearchTable).values({
      id,
      kind: "digest",
      subject: "Memecoin edge",
      summary: String(j.summary ?? "No summary returned."),
      findings: (Array.isArray(j.findings) ? j.findings : []) as any,
      sources: sources as any,
    });
    return { id };
  } catch (err) {
    logger.warn(`[crypto] research digest failed: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  } finally {
    digestRunning = false;
  }
}

/** Runs the digest at most once a day. */
export async function maybeRunDigest(): Promise<void> {
  if (!hasAnthropicKey()) return;
  const [last] = await db.select({ at: cryptoResearchTable.createdAt }).from(cryptoResearchTable).where(eq(cryptoResearchTable.kind, "digest")).orderBy(desc(cryptoResearchTable.createdAt)).limit(1);
  if (last && Date.now() - new Date(last.at).getTime() < 24 * 3_600_000) return;
  void runDigest();
}

// ── Token rumor check ────────────────────────────────────────────────────────

export interface RumorCheck {
  verdict: "verified" | "unverified" | "false" | "mixed" | "none";
  /** A scam signal (rug history, honeypot, impersonation, paid shill) → don't buy. */
  redFlags: string[];
  claims: Array<{ claim: string; status: "verified" | "unverified" | "false"; sources: string[] }>;
  summary: string;
  sources: Source[];
}

const RUMOR_SYSTEM = `You fact-check what is being said about one Solana memecoin for a trading bot. Search X/Twitter, Telegram mentions, crypto news, DexScreener and Solscan pages for the token's name, ticker and mint address.
List the main claims (narrative, partnerships, "KOL X bought", listings, dev doxxed, etc.). For each claim: "verified" only if a primary source (the project or person's own account, an on-chain record, a reputable outlet) confirms it, "false" if a credible source refutes it, otherwise "unverified". Treat anonymous hype, reposts and paid promotions as unverified.
Red flags: impersonating a real brand/person, dev rug history, honeypot/freeze authority, bundled supply, paid shill campaigns.
Reply with JSON only: {"verdict":"verified"|"unverified"|"false"|"mixed"|"none","redFlags":[string],"claims":[{"claim":string,"status":"verified"|"unverified"|"false","sources":[url]}],"summary":string (2 sentences)}. Use "none" when nothing is being said about it.`;

const rumorCalls: number[] = [];
const rumorCache = new Map<string, { at: number; check: RumorCheck }>();

/** Fact-check chatter about a token (cached 2 h, budgeted per hour). Null when unavailable. */
export async function checkTokenRumors(t: { mint: string; name: string; symbol: string }): Promise<RumorCheck | null> {
  if (!hasAnthropicKey()) return null;
  const hit = rumorCache.get(t.mint);
  if (hit && Date.now() - hit.at < 2 * 3_600_000) return hit.check;
  const now = Date.now();
  while (rumorCalls.length && now - rumorCalls[0]! > 3_600_000) rumorCalls.shift();
  if (rumorCalls.length >= RUMOR_BUDGET_PER_HOUR) return null;
  rumorCalls.push(now);
  try {
    const { json, sources } = await askWithWebSearch(
      RUMOR_SYSTEM,
      `Token: name ${JSON.stringify(t.name.slice(0, 60))}, ticker ${JSON.stringify(t.symbol.slice(0, 16))}, mint ${t.mint}. What is being said about it, and is it true?`,
      4,
      1500,
    );
    const j = (json ?? {}) as Partial<RumorCheck>;
    const check: RumorCheck = {
      verdict: (["verified", "unverified", "false", "mixed", "none"] as const).includes(j.verdict as any) ? (j.verdict as RumorCheck["verdict"]) : "unverified",
      redFlags: Array.isArray(j.redFlags) ? j.redFlags.map(String).slice(0, 6) : [],
      claims: Array.isArray(j.claims) ? j.claims.slice(0, 8) : [],
      summary: String(j.summary ?? ""),
      sources: sources.slice(0, 12),
    };
    rumorCache.set(t.mint, { at: Date.now(), check });
    await db.insert(cryptoResearchTable).values({
      id: randomUUID(),
      kind: "rumor",
      subject: `${t.symbol} · ${t.mint}`,
      verdict: check.verdict,
      summary: check.summary || "(no summary)",
      findings: { claims: check.claims, redFlags: check.redFlags } as any,
      sources: check.sources as any,
    });
    return check;
  } catch (err) {
    logger.warn(`[crypto] rumor check failed for ${t.symbol}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

/** Rumors never trigger a buy; they can only block one. */
export function rumorBlocks(check: RumorCheck | null): string | null {
  if (!check) return null;
  if (check.redFlags.length) return `red flags: ${check.redFlags.slice(0, 2).join("; ")}`;
  if (check.verdict === "false") return "the main claims about it are false";
  return null;
}
