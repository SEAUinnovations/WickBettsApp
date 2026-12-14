// ASHHEADS business wallet and mint settings, all from environment variables
// (Railway) so they change without a code release. The server holds only the
// treasury's PUBLIC address, never its secret key. The mint authority is a
// separate hot wallet that only pays mint rent (~0.003 SOL each).
//
//   ASHHEAD_TREASURY_WALLET     public address that receives every mint payment (SOL)
//   ASHHEAD_ROYALTY_WALLET      public address for the resale royalty (defaults to the treasury)
//   ASHHEAD_ROYALTY_BPS         resale royalty in basis points (500 = 5%)
//   ASHHEAD_MINT_AUTHORITY_KEY  secret key of the mint authority / collection update authority
//   ASHHEAD_COLLECTION_ADDRESS  the ASHHEADS Core collection (set after creating it)
//   ASHHEAD_PRICE_RANDOM_USD    50
//   ASHHEAD_PRICE_CUSTOM_USD    250
//   ASHHEAD_SUPPLY_CAP          3333
//   ASHHEAD_PUBLIC_API_URL      https base of this API as the world sees it, for metadata/media links
//   ASHHEAD_SHOP_URL            the shop page on the website (default https://wickbetts.com/ashheads)
//   ASHHEAD_SALES_OPEN          "true" to accept mints (default off)
//   SOLANA_RPC_URL              Solana endpoint (devnet first, mainnet at launch)

import { base58Decode, keypairFromSecret, type SolanaKeypair } from "../crypto/solana.js";

export interface AshheadConfig {
  treasury: string | null;
  royaltyWallet: string | null;
  royaltyBps: number;
  collection: string | null;
  priceRandomUsd: number;
  priceCustomUsd: number;
  supplyCap: number;
  publicApiUrl: string | null;
  shopUrl: string;
  salesOpen: boolean;
  /** Network name guessed from SOLANA_RPC_URL, shown in the shop and the admin panel. */
  network: "mainnet" | "devnet" | "testnet" | "custom";
}

export function isSolanaAddress(s: string | null | undefined): boolean {
  if (!s) return false;
  try {
    return base58Decode(s.trim()).length === 32;
  } catch {
    return false;
  }
}

function num(raw: string | undefined, def: number, min: number, max: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n >= min && n <= max ? n : def;
}

function network(): AshheadConfig["network"] {
  const u = (process.env.SOLANA_RPC_URL ?? "").toLowerCase();
  if (!u || u.includes("mainnet")) return "mainnet";
  if (u.includes("devnet")) return "devnet";
  if (u.includes("testnet")) return "testnet";
  return "custom";
}

/**
 * Reads and validates the settings. Throws when a wallet variable is set but
 * isn't a valid Solana address, so a typo never sends payments somewhere
 * unexpected (index.ts calls this at startup).
 */
export function readConfig(env: NodeJS.ProcessEnv = process.env): AshheadConfig {
  const treasury = env.ASHHEAD_TREASURY_WALLET?.trim() || null;
  if (treasury && !isSolanaAddress(treasury)) throw new Error("ASHHEAD_TREASURY_WALLET isn't a valid Solana address");
  const royalty = env.ASHHEAD_ROYALTY_WALLET?.trim() || treasury;
  if (royalty && !isSolanaAddress(royalty)) throw new Error("ASHHEAD_ROYALTY_WALLET isn't a valid Solana address");
  const collection = env.ASHHEAD_COLLECTION_ADDRESS?.trim() || null;
  if (collection && !isSolanaAddress(collection)) throw new Error("ASHHEAD_COLLECTION_ADDRESS isn't a valid Solana address");
  const api = env.ASHHEAD_PUBLIC_API_URL?.trim().replace(/\/+$/, "") || null;
  if (api && !/^https?:\/\//.test(api)) throw new Error("ASHHEAD_PUBLIC_API_URL must start with https://");
  return {
    treasury,
    royaltyWallet: royalty,
    royaltyBps: Math.round(num(env.ASHHEAD_ROYALTY_BPS, 500, 0, 2500)),
    collection,
    priceRandomUsd: num(env.ASHHEAD_PRICE_RANDOM_USD, 50, 1, 100_000),
    priceCustomUsd: num(env.ASHHEAD_PRICE_CUSTOM_USD, 250, 1, 100_000),
    supplyCap: Math.round(num(env.ASHHEAD_SUPPLY_CAP, 3333, 1, 100_000)),
    publicApiUrl: api,
    shopUrl: env.ASHHEAD_SHOP_URL?.trim() || "https://wickbetts.com/ashheads",
    salesOpen: env.ASHHEAD_SALES_OPEN?.trim().toLowerCase() === "true",
    network: network(),
  };
}

let cfg: AshheadConfig | null = null;
export function config(): AshheadConfig {
  return (cfg ??= readConfig());
}

let authority: SolanaKeypair | null | undefined;
/** The mint authority keypair, or null when unset. Throws on a malformed key. */
export function mintAuthority(): SolanaKeypair | null {
  if (authority !== undefined) return authority;
  const raw = process.env.ASHHEAD_MINT_AUTHORITY_KEY?.trim();
  authority = raw ? keypairFromSecret(raw) : null;
  const c = config();
  if (authority && c.treasury && authority.publicKey === c.treasury) {
    throw new Error("ASHHEAD_MINT_AUTHORITY_KEY must be a separate hot wallet, not the treasury");
  }
  return authority;
}

/** What's missing before mints can run; empty when ready. */
export function missingSettings(): string[] {
  const c = config();
  const out: string[] = [];
  if (!c.treasury) out.push("ASHHEAD_TREASURY_WALLET");
  if (!process.env.ASHHEAD_MINT_AUTHORITY_KEY?.trim()) out.push("ASHHEAD_MINT_AUTHORITY_KEY");
  if (!c.collection) out.push("ASHHEAD_COLLECTION_ADDRESS");
  if (!c.publicApiUrl) out.push("ASHHEAD_PUBLIC_API_URL");
  return out;
}

/** Startup check: throws on any malformed wallet setting. Called once from index.ts. */
export function assertAshheadConfig(): void {
  config();
  mintAuthority();
}
