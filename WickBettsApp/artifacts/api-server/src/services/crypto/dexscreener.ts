// DexScreener public API: prices, liquidity, volume and buy/sell counts for
// Solana tokens (pump.fun bonding curves included), plus trending lists.
// Free; ~300 req/min on pair endpoints, 60/min on profile/boost lists.

import { logger } from "../../lib/logger.js";

const BASE = "https://api.dexscreener.com";

export interface DexPair {
  chainId: string;
  dexId: string;
  pairAddress: string;
  baseToken: { address: string; name: string; symbol: string };
  quoteToken: { address: string; symbol: string };
  priceNative: number;
  priceUsd: number | null;
  txns: { m5: { buys: number; sells: number }; h1: { buys: number; sells: number }; h24: { buys: number; sells: number } };
  volume: { m5: number; h1: number; h6: number; h24: number };
  priceChange: { m5: number; h1: number; h6: number; h24: number };
  liquidityUsd: number | null;
  /** SOL side of the pool (quote), when the pair is quoted in SOL. */
  liquiditySol: number | null;
  marketCap: number | null;
  pairCreatedAt: number | null;
  socials: number;
  websites: number;
  boosts: number;
}

const WSOL = "So11111111111111111111111111111111111111112";

async function getJson(path: string, timeoutMs = 10_000): Promise<unknown> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(`${BASE}${path}`, { signal: ctrl.signal, headers: { Accept: "application/json" } });
    if (!res.ok) throw new Error(`DexScreener ${path} → ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

const n = (v: unknown): number => (typeof v === "number" ? v : typeof v === "string" ? Number(v) : NaN);
const z = (v: unknown): number => (Number.isFinite(n(v)) ? n(v) : 0);

export function parsePair(raw: unknown): DexPair | null {
  if (!raw || typeof raw !== "object") return null;
  const p = raw as Record<string, any>;
  if (!p.baseToken?.address || !p.pairAddress) return null;
  const priceNative = n(p.priceNative);
  if (!(priceNative > 0)) return null;
  const tx = (k: string) => ({ buys: z(p.txns?.[k]?.buys), sells: z(p.txns?.[k]?.sells) });
  const quoteIsSol = p.quoteToken?.address === WSOL || p.quoteToken?.symbol === "SOL";
  return {
    chainId: String(p.chainId),
    dexId: String(p.dexId ?? ""),
    pairAddress: String(p.pairAddress),
    baseToken: { address: String(p.baseToken.address), name: String(p.baseToken.name ?? ""), symbol: String(p.baseToken.symbol ?? "") },
    quoteToken: { address: String(p.quoteToken?.address ?? ""), symbol: String(p.quoteToken?.symbol ?? "") },
    priceNative: quoteIsSol ? priceNative : NaN,
    priceUsd: Number.isFinite(n(p.priceUsd)) ? n(p.priceUsd) : null,
    txns: { m5: tx("m5"), h1: tx("h1"), h24: tx("h24") },
    volume: { m5: z(p.volume?.m5), h1: z(p.volume?.h1), h6: z(p.volume?.h6), h24: z(p.volume?.h24) },
    priceChange: { m5: z(p.priceChange?.m5), h1: z(p.priceChange?.h1), h6: z(p.priceChange?.h6), h24: z(p.priceChange?.h24) },
    liquidityUsd: Number.isFinite(n(p.liquidity?.usd)) ? n(p.liquidity.usd) : null,
    liquiditySol: quoteIsSol && Number.isFinite(n(p.liquidity?.quote)) ? n(p.liquidity.quote) : null,
    marketCap: Number.isFinite(n(p.marketCap)) ? n(p.marketCap) : Number.isFinite(n(p.fdv)) ? n(p.fdv) : null,
    pairCreatedAt: Number.isFinite(n(p.pairCreatedAt)) ? n(p.pairCreatedAt) : null,
    socials: Array.isArray(p.info?.socials) ? p.info.socials.length : 0,
    websites: Array.isArray(p.info?.websites) ? p.info.websites.length : 0,
    boosts: z(p.boosts?.active),
  };
}

/**
 * Best SOL-quoted pair per token for up to 30 mints per call, batched.
 * "Best" = most liquid; a bonding-curve token has one pump.fun pair.
 */
export async function pairsForMints(mints: string[]): Promise<Map<string, DexPair>> {
  const out = new Map<string, DexPair>();
  const unique = [...new Set(mints)];
  for (let i = 0; i < unique.length; i += 30) {
    const batch = unique.slice(i, i + 30);
    try {
      const raw = await getJson(`/tokens/v1/solana/${batch.join(",")}`);
      for (const r of Array.isArray(raw) ? raw : []) {
        const p = parsePair(r);
        if (!p || p.chainId !== "solana" || !Number.isFinite(p.priceNative)) continue;
        const prev = out.get(p.baseToken.address);
        if (!prev || (p.liquidityUsd ?? 0) > (prev.liquidityUsd ?? 0)) out.set(p.baseToken.address, p);
      }
    } catch (err) {
      logger.warn({ err: err instanceof Error ? err.message : String(err) }, "[crypto] DexScreener tokens lookup failed");
    }
  }
  return out;
}

/** Solana tokens currently boosted or with fresh profiles: the "trending" pool to screen. */
export async function trendingSolanaMints(): Promise<string[]> {
  const lists = await Promise.allSettled([
    getJson("/token-boosts/top/v1"),
    getJson("/token-boosts/latest/v1"),
    getJson("/token-profiles/latest/v1"),
  ]);
  const mints: string[] = [];
  for (const l of lists) {
    if (l.status !== "fulfilled" || !Array.isArray(l.value)) continue;
    for (const r of l.value as Array<Record<string, unknown>>) {
      if (r.chainId === "solana" && typeof r.tokenAddress === "string") mints.push(r.tokenAddress);
    }
  }
  return [...new Set(mints)];
}

/** Is this a pump.fun token? Mints launched there end in "pump". */
export const isPumpMint = (mint: string) => mint.endsWith("pump");
