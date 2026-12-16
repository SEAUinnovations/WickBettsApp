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
import { db, cryptoResearchTable, cryptoTrackedWalletsTable } from "../../lib/db.js";
import { base58Decode } from "./solana.js";
import { backfillWallet } from "./walletTracker.js";
import { rumorBlockReason } from "./rumorRules.js";
import { assertClaudeAvailable, claudePause, extractJson, hasAnthropicKey, noteClaudeFailure } from "../../lib/anthropic.js";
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
  assertClaudeAvailable();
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
  if (!res.ok) {
    const msg = body?.error?.message ?? res.statusText;
    noteClaudeFailure(res.status, msg, Number(res.headers.get("retry-after")) || null);
    throw new Error(`Claude API ${res.status}: ${msg}`);
  }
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

/** A failed digest waits this long before trying again (it used to retry every tick). */
export const DIGEST_RETRY_MS = 60 * 60_000;
let lastDigestAttempt = 0;

/** Runs the digest at most once a day; after a failure, at most once an hour. */
export async function maybeRunDigest(now = Date.now()): Promise<void> {
  if (!hasAnthropicKey() || claudePause(now)) return;
  if (now - lastDigestAttempt < DIGEST_RETRY_MS) return;
  const [last] = await db.select({ at: cryptoResearchTable.createdAt }).from(cryptoResearchTable).where(eq(cryptoResearchTable.kind, "digest")).orderBy(desc(cryptoResearchTable.createdAt)).limit(1);
  if (last && now - new Date(last.at).getTime() < 24 * 3_600_000) return;
  lastDigestAttempt = now;
  void runDigest();
}

// ── Wallet discovery ─────────────────────────────────────────────────────────
// The analyst finds candidate wallets itself (GMGN / Birdeye / Cielo / Kolscan
// leaderboards, KOL wallets people publish). Their claimed P&L is never
// trusted: each one joins as "watching" and is verified only by the round
// trips the tracker sees it make on-chain. Wallets that prove unprofitable,
// too fast to copy, or inactive are dropped to make room for new ones.

export const DISCOVERY = {
  /** Slots the analyst may fill; the rest stay free for wallets you add. */
  maxAnalystWallets: 20,
  maxTracked: 30,
  /** Drop an analyst wallet with no swaps seen after this long. */
  inactiveAfterMs: 7 * 86_400_000,
  everyMs: 24 * 3_600_000,
  /** Sooner while there are few wallets to watch. */
  everyMsWhenFew: 6 * 3_600_000,
  fewBelow: 5,
} as const;

const DISCOVERY_SYSTEM = `You find Solana wallets of consistently profitable memecoin traders for a copy-trading bot to WATCH (the bot verifies them itself from on-chain trades, so leaderboard numbers are only leads).
Search public sources: GMGN, Birdeye, Cielo and Kolscan leaderboards or pages, Solscan/Dune dashboards, and KOLs who publicly share their trading wallet (X posts, Telegram, blogs).
Rules: only full base58 Solana WALLET addresses (32–44 chars) that you actually saw on a page (never guess, complete or invent one); not token mints, programs, exchanges, bots' contract addresses or burn addresses. Prefer wallets with a long record of many trades and holding minutes to hours, not milliseconds (snipers can't be copied). Skip anything flagged as a scammer, insider or wash trader.
Return only JSON: {"wallets":[{"address":"...","label":"short name or KOL handle","source":"url where you saw it","claim":"what the page claims, e.g. 30d PnL / win rate"}]} with at most 10 wallets.`;

let discoveryRunning = false;

export function validSolanaAddress(a: unknown): a is string {
  if (typeof a !== "string" || a.length < 32 || a.length > 44) return false;
  try {
    return base58Decode(a).length === 32;
  } catch {
    return false;
  }
}

type Log = (kind: string, message: string) => Promise<void>;

/** Drops analyst-found wallets that proved bad or never traded. Returns how many were removed. */
async function pruneAnalystWallets(log: Log): Promise<number> {
  const rows = await db.select().from(cryptoTrackedWalletsTable);
  let removed = 0;
  for (const w of rows) {
    if (!String(w.source ?? "").startsWith("analyst")) continue;
    const st = (w.stats as { status?: string; rounds?: number; why?: string } | null) ?? null;
    const idle = !w.lastSignature && Date.now() - new Date(w.addedAt).getTime() > DISCOVERY.inactiveAfterMs;
    if (st?.status === "rejected" || idle) {
      await db.delete(cryptoTrackedWalletsTable).where(eq(cryptoTrackedWalletsTable.address, w.address));
      removed++;
      await log("wallet", `Dropped ${w.label ?? w.address}: ${st?.status === "rejected" ? st.why ?? "failed the fact-check" : "no trades seen in 7 days"}`);
    }
  }
  return removed;
}

export async function runWalletDiscovery(log: Log): Promise<{ added: number; removed: number } | null> {
  if (!hasAnthropicKey() || discoveryRunning) return null;
  discoveryRunning = true;
  try {
    const removed = await pruneAnalystWallets(log);
    const rows = await db.select().from(cryptoTrackedWalletsTable);
    const known = new Set(rows.map((r: { address: string }) => r.address));
    const analystCount = rows.filter((r: { source: string | null }) => String(r.source ?? "").startsWith("analyst")).length;
    const room = Math.min(DISCOVERY.maxAnalystWallets - analystCount, DISCOVERY.maxTracked - rows.length);
    if (room <= 0) return { added: 0, removed };

    const { json, sources } = await askWithWebSearch(
      DISCOVERY_SYSTEM,
      `Today is ${new Date().toISOString().slice(0, 10)}. Find up to 10 candidate wallets. Already tracking (skip these): ${[...known].join(", ") || "none"}.`,
      8,
      3000,
    );
    const found = Array.isArray((json as { wallets?: unknown[] } | null)?.wallets) ? ((json as { wallets: any[] }).wallets as any[]) : [];
    const seenUrls = new Set(sources.map((x) => x.url));
    let added = 0;
    const accepted: { address: string; label: string | null; source: string | null; claim: string | null }[] = [];
    for (const w of found) {
      if (added >= room) break;
      if (!validSolanaAddress(w?.address) || known.has(w.address)) continue;
      const src = typeof w.source === "string" ? w.source.slice(0, 300) : null;
      const label = typeof w.label === "string" ? w.label.slice(0, 60) : null;
      const claim = typeof w.claim === "string" ? w.claim.slice(0, 200) : null;
      await db
        .insert(cryptoTrackedWalletsTable)
        .values({ address: w.address, label, source: `analyst: ${src ?? "web search"}${src && !seenUrls.has(src) ? " (source not in search results)" : ""}`, enabled: true })
        .onConflictDoNothing();
      known.add(w.address);
      accepted.push({ address: w.address, label, source: src, claim });
      added++;
      void backfillWallet(w.address).catch(() => undefined);
      await log("wallet", `Analyst found ${label ?? w.address} (${claim ?? "no claim"}; ${src ?? "no source"}). Watching it; trusted only after its own on-chain round trips prove it.`);
    }
    await db.insert(cryptoResearchTable).values({
      id: randomUUID(),
      kind: "wallet_discovery",
      subject: "Wallet discovery",
      summary: `Added ${added} wallet${added === 1 ? "" : "s"} to watch; dropped ${removed}.`,
      findings: accepted as any,
      sources: sources as any,
    });
    return { added, removed };
  } catch (err) {
    logger.warn(`[crypto] wallet discovery failed: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  } finally {
    discoveryRunning = false;
  }
}

/** Daily, or every 6h while fewer than 5 wallets are tracked. */
export async function maybeDiscoverWallets(log: Log): Promise<void> {
  if (!hasAnthropicKey()) return;
  const [last] = await db.select({ at: cryptoResearchTable.createdAt }).from(cryptoResearchTable).where(eq(cryptoResearchTable.kind, "wallet_discovery")).orderBy(desc(cryptoResearchTable.createdAt)).limit(1);
  const tracked = (await db.select({ a: cryptoTrackedWalletsTable.address }).from(cryptoTrackedWalletsTable)).length;
  const every = tracked < DISCOVERY.fewBelow ? DISCOVERY.everyMsWhenFew : DISCOVERY.everyMs;
  if (last && Date.now() - new Date(last.at).getTime() < every) return;
  void runWalletDiscovery(log);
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
Red flags are ONLY concrete evidence of a scam: impersonating a real brand/person, the dev's rug history, a confirmed honeypot or active freeze/mint authority, bundled supply, paid shill campaigns, the dev dumping. Missing information is NOT a red flag: a pump.fun coin minutes old normally has no website, no X account, no news and no indexed DexScreener/Solscan page, and many coins share a ticker. Mention those in the summary, never in redFlags.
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
  return rumorBlockReason(check);
}
