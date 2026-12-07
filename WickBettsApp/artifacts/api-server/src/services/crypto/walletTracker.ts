// Watches the tracked smart-money wallets on chain and keeps their scores
// current. Every 90 s: new signatures for each wallet (a few per wallet), the
// parsed transactions, the swaps they contain, and a fresh WalletScore from
// every round trip we have seen. Uses the Solana RPC (SOLANA_RPC_URL; the
// public endpoint works for a small watchlist).

import { desc, eq, gte, inArray } from "drizzle-orm";
import { db, cryptoTrackedWalletsTable, cryptoWalletSwapsTable, type CryptoTrackedWallet } from "../../lib/db.js";
import { logger } from "../../lib/logger.js";
import { rpcUrl } from "./rpc.js";
import { copySignals, roundTrips, scoreWallet, swapFromTransaction, type CopySignal, type WalletScore, type WalletSwap } from "./smartMoney.js";

const POLL_MS = 90_000;
const MAX_WALLETS = 30;
const MAX_NEW_TX_PER_WALLET = 6;

let rpcId = 0;
async function rpc<T>(method: string, params: unknown[]): Promise<T> {
  const res = await fetch(rpcUrl(), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
    signal: AbortSignal.timeout(15_000),
  });
  const json = (await res.json()) as { result?: T; error?: { message?: string } };
  if (json.error) throw new Error(`RPC ${method}: ${json.error.message ?? "error"}`);
  return json.result as T;
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Backfill one wallet now (when it's added) and score it. */
export async function backfillWallet(address: string): Promise<WalletScore | null> {
  const [w] = (await db.select().from(cryptoTrackedWalletsTable).where(eq(cryptoTrackedWalletsTable.address, address))) as CryptoTrackedWallet[];
  if (!w) return null;
  await pollWallet(w);
  return rescoreWallet(address);
}

export const trackerStatus = { lastRunAt: 0, lastError: null as string | null, wallets: 0, swapsSeen: 0 };
let running = false;
let lastRun = 0;

async function pollWallet(w: CryptoTrackedWallet): Promise<number> {
  // First look at a wallet: backfill its recent history so it can be scored
  // sooner; after that, only what's new.
  const backfill = !w.lastSignature;
  const sigs = await rpc<Array<{ signature: string; err: unknown; blockTime: number | null }>>("getSignaturesForAddress", [
    w.address,
    { limit: backfill ? 100 : 20, ...(w.lastSignature ? { until: w.lastSignature } : {}), commitment: "confirmed" },
  ]);
  if (!sigs.length) return 0;
  const fresh = sigs.filter((s) => !s.err).slice(0, backfill ? 80 : MAX_NEW_TX_PER_WALLET);
  let added = 0;
  for (const s of fresh) {
    await pause(120);
    const tx = await rpc<Parameters<typeof swapFromTransaction>[0] | null>("getTransaction", [
      s.signature,
      { encoding: "jsonParsed", commitment: "confirmed", maxSupportedTransactionVersion: 0 },
    ]).catch(() => null);
    if (!tx) continue;
    const swap = swapFromTransaction(tx, w.address);
    if (!swap) continue;
    await db
      .insert(cryptoWalletSwapsTable)
      .values({ signature: s.signature, wallet: w.address, mint: swap.mint, side: swap.side, sol: swap.sol, tokens: swap.tokens, at: new Date(swap.at || Date.now()) })
      .onConflictDoNothing();
    added++;
  }
  await db.update(cryptoTrackedWalletsTable).set({ lastSignature: sigs[0]!.signature, checkedAt: new Date() }).where(eq(cryptoTrackedWalletsTable.address, w.address));
  return added;
}

/** Recomputes a wallet's score from every swap we've seen it make. */
export async function rescoreWallet(address: string): Promise<WalletScore> {
  const rows = await db.select().from(cryptoWalletSwapsTable).where(eq(cryptoWalletSwapsTable.wallet, address));
  const swaps: WalletSwap[] = rows.map((r: any) => ({ wallet: r.wallet, mint: r.mint, side: r.side, sol: r.sol, tokens: r.tokens, at: new Date(r.at).getTime(), signature: r.signature }));
  const score = scoreWallet(roundTrips(swaps));
  await db.update(cryptoTrackedWalletsTable).set({ stats: score as any }).where(eq(cryptoTrackedWalletsTable.address, address));
  return score;
}

/** Called from the crypto runner each tick; polls at most every 90 s. */
export async function maybePollWallets(): Promise<void> {
  if (running || Date.now() - lastRun < POLL_MS) return;
  running = true;
  lastRun = Date.now();
  try {
    const wallets = (await db.select().from(cryptoTrackedWalletsTable).where(eq(cryptoTrackedWalletsTable.enabled, true)).limit(MAX_WALLETS)) as CryptoTrackedWallet[];
    trackerStatus.wallets = wallets.length;
    for (const w of wallets) {
      try {
        const added = await pollWallet(w);
        if (added) {
          trackerStatus.swapsSeen += added;
          await rescoreWallet(w.address);
        }
      } catch (err) {
        trackerStatus.lastError = `${w.label ?? w.address.slice(0, 6)}: ${err instanceof Error ? err.message : String(err)}`;
      }
      await pause(200);
    }
    trackerStatus.lastRunAt = Date.now();
  } catch (err) {
    trackerStatus.lastError = err instanceof Error ? err.message : String(err);
    logger.warn(`[crypto] wallet tracker: ${trackerStatus.lastError}`);
  } finally {
    running = false;
  }
}

/** Copy signals from the last 10 minutes of tracked-wallet buys. */
export async function currentCopySignals(launchedAt: Map<string, number>): Promise<CopySignal[]> {
  const since = new Date(Date.now() - 10 * 60_000);
  const [buys, wallets] = await Promise.all([
    db.select().from(cryptoWalletSwapsTable).where(gte(cryptoWalletSwapsTable.at, since)).orderBy(desc(cryptoWalletSwapsTable.at)).limit(300),
    db.select().from(cryptoTrackedWalletsTable),
  ]);
  const status = new Map<string, WalletScore["status"]>(
    wallets.map((w: any) => [w.address, ((w.stats as WalletScore | null)?.status ?? "watching") as WalletScore["status"]]),
  );
  const swaps: WalletSwap[] = buys.map((r: any) => ({ wallet: r.wallet, mint: r.mint, side: r.side, sol: r.sol, tokens: r.tokens, at: new Date(r.at).getTime(), signature: r.signature }));
  return copySignals(swaps, status, { now: Date.now(), launchedAt });
}

/** Labels for the wallets in a signal, for messages. */
export async function walletLabels(addresses: string[]): Promise<Map<string, string>> {
  if (!addresses.length) return new Map();
  const rows = await db.select().from(cryptoTrackedWalletsTable).where(inArray(cryptoTrackedWalletsTable.address, addresses));
  return new Map(rows.map((r: any) => [r.address, r.label || `${r.address.slice(0, 4)}…${r.address.slice(-4)}`]));
}
