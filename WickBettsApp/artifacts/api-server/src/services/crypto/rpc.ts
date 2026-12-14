// Minimal Solana JSON-RPC over fetch: balances, send, confirm, and reading
// what a confirmed transaction actually did to the bot wallet.
// SOLANA_RPC_URL should be a paid endpoint (Helius, QuickNode, Chainstack…);
// the public one rate-limits and drops sends under load.

import { LAMPORTS_PER_SOL } from "./solana.js";

export const rpcUrl = () => process.env.SOLANA_RPC_URL?.trim() || "https://api.mainnet-beta.solana.com";

let rpcId = 0;
async function rpc<T>(method: string, params: unknown[], timeoutMs = 15_000): Promise<T> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(rpcUrl(), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
      signal: ctrl.signal,
    });
    const json = (await res.json()) as { result?: T; error?: { message?: string } };
    if (json.error) throw new Error(`RPC ${method}: ${json.error.message ?? "error"}`);
    return json.result as T;
  } finally {
    clearTimeout(t);
  }
}

export async function getSolBalance(pubkey: string): Promise<number> {
  const r = await rpc<{ value: number }>("getBalance", [pubkey, { commitment: "confirmed" }]);
  return r.value / LAMPORTS_PER_SOL;
}

/** Sends a signed transaction (base64) and returns its signature. */
export async function sendTransaction(signed: Uint8Array): Promise<string> {
  return rpc<string>("sendTransaction", [
    Buffer.from(signed).toString("base64"),
    { encoding: "base64", skipPreflight: false, preflightCommitment: "confirmed", maxRetries: 3 },
  ]);
}

/** Polls until confirmed, failed, or timeout. */
export async function confirmTransaction(signature: string, timeoutMs = 60_000): Promise<{ ok: boolean; error: string | null }> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    const r = await rpc<{ value: Array<{ confirmationStatus?: string; err: unknown } | null> }>("getSignatureStatuses", [
      [signature],
      { searchTransactionHistory: false },
    ]).catch(() => null);
    const s = r?.value?.[0];
    if (s) {
      if (s.err) return { ok: false, error: JSON.stringify(s.err).slice(0, 200) };
      if (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized") return { ok: true, error: null };
    }
    await new Promise((res) => setTimeout(res, 2_000));
  }
  return { ok: false, error: "Not confirmed within 60s" };
}

export interface TxEffect {
  /** SOL change for the wallet (negative on a buy), fees included. */
  solDelta: number;
  /** Token change for the wallet in this mint (positive on a buy). */
  tokenDelta: number;
}

interface TokenBalance {
  mint: string;
  owner?: string;
  uiTokenAmount: { uiAmount: number | null; uiAmountString?: string };
}

/** Exact fill from the confirmed transaction: SOL and token deltas for our wallet. */
export function effectFromTransaction(
  tx: {
    meta: { preBalances: number[]; postBalances: number[]; preTokenBalances?: TokenBalance[]; postTokenBalances?: TokenBalance[] } | null;
    transaction: { message: { accountKeys: Array<string | { pubkey: string }> } };
  },
  wallet: string,
  mint: string,
): TxEffect | null {
  if (!tx.meta) return null;
  const keys = tx.transaction.message.accountKeys.map((k) => (typeof k === "string" ? k : k.pubkey));
  const idx = keys.indexOf(wallet);
  if (idx < 0) return null;
  const solDelta = ((tx.meta.postBalances[idx] ?? 0) - (tx.meta.preBalances[idx] ?? 0)) / LAMPORTS_PER_SOL;
  const amt = (list: TokenBalance[] | undefined) =>
    (list ?? [])
      .filter((b) => b.mint === mint && b.owner === wallet)
      .reduce((s, b) => s + (b.uiTokenAmount.uiAmount ?? Number(b.uiTokenAmount.uiAmountString ?? 0)), 0);
  return { solDelta, tokenDelta: amt(tx.meta.postTokenBalances) - amt(tx.meta.preTokenBalances) };
}

export async function getTransactionEffect(signature: string, wallet: string, mint: string): Promise<TxEffect | null> {
  for (let i = 0; i < 5; i++) {
    const tx = await rpc<Parameters<typeof effectFromTransaction>[0] | null>("getTransaction", [
      signature,
      { encoding: "jsonParsed", commitment: "confirmed", maxSupportedTransactionVersion: 0 },
    ]).catch(() => null);
    if (tx) return effectFromTransaction(tx, wallet, mint);
    await new Promise((res) => setTimeout(res, 2_000));
  }
  return null;
}

/** Tokens of `mint` the wallet holds now. */
export async function getTokenBalance(wallet: string, mint: string): Promise<number> {
  const r = await rpc<{ value: Array<{ account: { data: { parsed: { info: { tokenAmount: { uiAmount: number | null } } } } } }> }>(
    "getTokenAccountsByOwner",
    [wallet, { mint }, { encoding: "jsonParsed", commitment: "confirmed" }],
  );
  return r.value.reduce((s, a) => s + (a.account.data.parsed.info.tokenAmount.uiAmount ?? 0), 0);
}

const SYSTEM_PROGRAM = "11111111111111111111111111111111";

/**
 * Share of supply held by the 10 largest real holders. Token accounts whose
 * owner is a program account (the pump.fun bonding curve, an AMM pool vault)
 * are left out: only wallets (owned by the System Program) count.
 */
export async function top10HolderShare(mint: string): Promise<number | null> {
  try {
    const [largest, supply] = await Promise.all([
      rpc<{ value: Array<{ address: string; uiAmount: number | null }> }>("getTokenLargestAccounts", [mint, { commitment: "confirmed" }]),
      rpc<{ value: { uiAmount: number | null } }>("getTokenSupply", [mint]),
    ]);
    const total = supply.value.uiAmount ?? 0;
    if (!(total > 0) || !largest.value.length) return null;
    const accts = await rpc<{ value: Array<{ data: { parsed?: { info?: { owner?: string } } } } | null> }>("getMultipleAccounts", [largest.value.map((a) => a.address), { encoding: "jsonParsed" }]);
    const owners = accts.value.map((a) => a?.data?.parsed?.info?.owner ?? null);
    const uniq = [...new Set(owners.filter((o): o is string => !!o))];
    const ownerAccts = uniq.length ? await rpc<{ value: Array<{ owner: string } | null> }>("getMultipleAccounts", [uniq, { encoding: "base64", dataSlice: { offset: 0, length: 0 } }]) : { value: [] };
    const isProgramOwned = new Map(uniq.map((o, i) => [o, !!ownerAccts.value[i] && ownerAccts.value[i]!.owner !== SYSTEM_PROGRAM]));
    const wallets = largest.value.filter((_, i) => owners[i] && !isProgramOwned.get(owners[i]!)).slice(0, 10);
    return wallets.reduce((s, a) => s + (a.uiAmount ?? 0), 0) / total;
  } catch {
    return null;
  }
}

// ── Used by ASHHEADS (services/ashheads/mint.ts) ────────────────────────────

/** Raw JSON-RPC call, for methods without a helper here. */
export const rpcCall = <T>(method: string, params: unknown[], timeoutMs?: number) => rpc<T>(method, params, timeoutMs);

export async function getLatestBlockhash(): Promise<{ blockhash: string; lastValidBlockHeight: number }> {
  const r = await rpc<{ value: { blockhash: string; lastValidBlockHeight: number } }>("getLatestBlockhash", [{ commitment: "confirmed" }]);
  return r.value;
}

/** Account data (base64-decoded) and owner program, or null if the account doesn't exist. */
export async function getAccountInfo(pubkey: string): Promise<{ data: Buffer; owner: string; lamports: number } | null> {
  const r = await rpc<{ value: { data: [string, string]; owner: string; lamports: number } | null }>("getAccountInfo", [
    pubkey,
    { encoding: "base64", commitment: "confirmed" },
  ]);
  return r.value ? { data: Buffer.from(r.value.data[0], "base64"), owner: r.value.owner, lamports: r.value.lamports } : null;
}

export async function getMultipleAccounts(pubkeys: string[]): Promise<Array<{ data: Buffer; owner: string } | null>> {
  const out: Array<{ data: Buffer; owner: string } | null> = [];
  for (let i = 0; i < pubkeys.length; i += 100) {
    const r = await rpc<{ value: Array<{ data: [string, string]; owner: string } | null> }>("getMultipleAccounts", [
      pubkeys.slice(i, i + 100),
      { encoding: "base64", commitment: "confirmed" },
    ]);
    for (const v of r.value) out.push(v ? { data: Buffer.from(v.data[0], "base64"), owner: v.owner } : null);
  }
  return out;
}

/** Confirmed transaction with balances, or null if not found yet. */
export async function getTransaction(signature: string): Promise<{
  meta: { err: unknown; preBalances: number[]; postBalances: number[] } | null;
  transaction: { message: { accountKeys: Array<string | { pubkey: string }> } };
} | null> {
  return rpc("getTransaction", [signature, { encoding: "jsonParsed", commitment: "confirmed", maxSupportedTransactionVersion: 0 }]);
}
