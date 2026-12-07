// Smart-money copy signals, fact-checked. Pure (no DB, no network).
//
// We don't trust a wallet because a leaderboard, a KOL list or a blog says
// it's profitable: we watch it ourselves and score only the round trips we
// saw it make (buy → sell on the same token). A wallet is VERIFIED when its
// observed returns are positive and statistically distinguishable from luck
// (t-statistic > 1.645 over at least 8 closed round trips, the screen used in
// "Predictable profitability of meme coin traders", arXiv 2601.08641). Only
// verified wallets can trigger a copy; unverified ones only add context.
//
// Copying is also filtered for the ways copiers get burned:
//   - sniper / launch-block buys (we can't get their fill),
//   - buys we'd be too late for (price already well above their entry),
//   - wallets that dump fast (median hold too short to follow).

export interface WalletSwap {
  wallet: string;
  mint: string;
  side: "buy" | "sell";
  sol: number;
  tokens: number;
  at: number;
  signature: string;
}

/**
 * The wallet's swap in a parsed transaction: SOL and token deltas for that
 * wallet. One mint per transaction (the largest token change). Null when the
 * transaction isn't a SOL ⇄ token swap by this wallet.
 */
export function swapFromTransaction(
  tx: {
    blockTime?: number | null;
    meta: {
      err?: unknown;
      fee?: number;
      preBalances: number[];
      postBalances: number[];
      preTokenBalances?: Array<{ mint: string; owner?: string; uiTokenAmount: { uiAmount: number | null; uiAmountString?: string } }>;
      postTokenBalances?: Array<{ mint: string; owner?: string; uiTokenAmount: { uiAmount: number | null; uiAmountString?: string } }>;
    } | null;
    transaction: { signatures?: string[]; message: { accountKeys: Array<string | { pubkey: string }> } };
  },
  wallet: string,
): WalletSwap | null {
  if (!tx.meta || tx.meta.err) return null;
  const keys = tx.transaction.message.accountKeys.map((k) => (typeof k === "string" ? k : k.pubkey));
  const idx = keys.indexOf(wallet);
  if (idx < 0) return null;
  const solDelta = ((tx.meta.postBalances[idx] ?? 0) - (tx.meta.preBalances[idx] ?? 0)) / 1e9;
  const amt = (list: typeof tx.meta.preTokenBalances, mint: string) =>
    (list ?? []).filter((b) => b.mint === mint && b.owner === wallet).reduce((s, b) => s + (b.uiTokenAmount.uiAmount ?? Number(b.uiTokenAmount.uiAmountString ?? 0)), 0);
  const mints = new Set([...(tx.meta.preTokenBalances ?? []), ...(tx.meta.postTokenBalances ?? [])].filter((b) => b.owner === wallet).map((b) => b.mint));
  mints.delete("So11111111111111111111111111111111111111112"); // wrapped SOL
  let best: { mint: string; delta: number } | null = null;
  for (const m of mints) {
    const d = amt(tx.meta.postTokenBalances, m) - amt(tx.meta.preTokenBalances, m);
    if (d !== 0 && (!best || Math.abs(d) > Math.abs(best.delta))) best = { mint: m, delta: d };
  }
  if (!best) return null;
  // A buy spends SOL and gains tokens; a sell the reverse. Ignore transfers.
  if (best.delta > 0 && solDelta < -0.0005) return { wallet, mint: best.mint, side: "buy", sol: -solDelta, tokens: best.delta, at: (tx.blockTime ?? 0) * 1000, signature: tx.transaction.signatures?.[0] ?? "" };
  if (best.delta < 0 && solDelta > 0.0005) return { wallet, mint: best.mint, side: "sell", sol: solDelta, tokens: -best.delta, at: (tx.blockTime ?? 0) * 1000, signature: tx.transaction.signatures?.[0] ?? "" };
  return null;
}

export interface RoundTrip {
  mint: string;
  solIn: number;
  solOut: number;
  ret: number;
  openedAt: number;
  closedAt: number;
}

/**
 * Closed round trips from a wallet's swaps (oldest first). A round trip closes
 * when ≥ 90% of the tokens bought have been sold.
 */
export function roundTrips(swaps: WalletSwap[]): RoundTrip[] {
  const open = new Map<string, { solIn: number; solOut: number; bought: number; sold: number; openedAt: number }>();
  const out: RoundTrip[] = [];
  for (const s of [...swaps].sort((a, b) => a.at - b.at)) {
    let p = open.get(s.mint);
    if (s.side === "buy") {
      if (!p) {
        p = { solIn: 0, solOut: 0, bought: 0, sold: 0, openedAt: s.at };
        open.set(s.mint, p);
      }
      p.solIn += s.sol;
      p.bought += s.tokens;
    } else if (p) {
      p.solOut += s.sol;
      p.sold += s.tokens;
      if (p.sold >= p.bought * 0.9 && p.solIn > 0) {
        out.push({ mint: s.mint, solIn: p.solIn, solOut: p.solOut, ret: p.solOut / p.solIn - 1, openedAt: p.openedAt, closedAt: s.at });
        open.delete(s.mint);
      }
    }
  }
  return out;
}

export interface WalletScore {
  rounds: number;
  wins: number;
  winRate: number;
  avgReturn: number;
  stdReturn: number;
  tStat: number | null;
  pnlSol: number;
  medianHoldMin: number | null;
  status: "verified" | "watching" | "rejected";
  why: string;
}

export const VERIFY = { minRounds: 8, minT: 1.645, minMedianHoldMin: 2, rejectAfter: 15 } as const;

export function scoreWallet(trips: RoundTrip[]): WalletScore {
  const n = trips.length;
  const rets = trips.map((t) => Math.max(-1, Math.min(t.ret, 20))); // cap 20x so one moonshot can't carry it
  const avg = n ? rets.reduce((a, b) => a + b, 0) / n : 0;
  const sd = n > 1 ? Math.sqrt(rets.reduce((a, r) => a + (r - avg) ** 2, 0) / (n - 1)) : 0;
  const t = n > 1 && sd > 0 ? avg / (sd / Math.sqrt(n)) : null;
  const holds = trips.map((x) => (x.closedAt - x.openedAt) / 60_000).sort((a, b) => a - b);
  const medianHold = holds.length ? holds[Math.floor(holds.length / 2)]! : null;
  const wins = trips.filter((x) => x.ret > 0).length;
  const base = { rounds: n, wins, winRate: n ? wins / n : 0, avgReturn: avg, stdReturn: sd, tStat: t, pnlSol: trips.reduce((a, x) => a + x.solOut - x.solIn, 0), medianHoldMin: medianHold };
  if (n < VERIFY.minRounds) return { ...base, status: "watching", why: `${n}/${VERIFY.minRounds} round trips observed; not enough to verify` };
  if (medianHold !== null && medianHold < VERIFY.minMedianHoldMin) return { ...base, status: "rejected", why: `median hold ${medianHold.toFixed(1)} min: too fast to copy` };
  if (avg > 0 && t !== null && t > VERIFY.minT) return { ...base, status: "verified", why: `+${(avg * 100).toFixed(0)}% avg over ${n} observed round trips, t=${t.toFixed(2)}` };
  if (n >= VERIFY.rejectAfter && avg <= 0) return { ...base, status: "rejected", why: `${(avg * 100).toFixed(0)}% avg over ${n} observed round trips: not profitable` };
  return { ...base, status: "watching", why: `${(avg * 100).toFixed(0)}% avg, t=${t === null ? "—" : t.toFixed(2)} over ${n}: not yet better than luck` };
}

export interface CopySignal {
  mint: string;
  wallets: string[];
  verified: number;
  firstBuyAt: number;
  /** Average SOL per token the copied wallets paid. */
  avgEntryPriceSol: number;
  reason: string;
}

/**
 * Tokens recently bought by tracked wallets. A signal needs one verified
 * wallet, or two different tracked wallets agreeing. Launch-block (sniper)
 * buys are ignored when we know the launch time.
 */
export function copySignals(
  buys: WalletSwap[],
  status: Map<string, WalletScore["status"]>,
  opts: { now: number; windowMs?: number; launchedAt?: Map<string, number> },
): CopySignal[] {
  const windowMs = opts.windowMs ?? 10 * 60_000;
  const by = new Map<string, WalletSwap[]>();
  for (const b of buys) {
    if (b.side !== "buy" || opts.now - b.at > windowMs) continue;
    if (status.get(b.wallet) === "rejected") continue;
    const launched = opts.launchedAt?.get(b.mint);
    if (launched !== undefined && b.at - launched < 15_000) continue; // sniper buy: can't copy that fill
    const list = by.get(b.mint) ?? [];
    list.push(b);
    by.set(b.mint, list);
  }
  const out: CopySignal[] = [];
  for (const [mint, list] of by) {
    const wallets = [...new Set(list.map((b) => b.wallet))];
    const verified = wallets.filter((w) => status.get(w) === "verified").length;
    if (verified < 1 && wallets.length < 2) continue;
    const sol = list.reduce((a, b) => a + b.sol, 0);
    const tokens = list.reduce((a, b) => a + b.tokens, 0);
    out.push({
      mint,
      wallets,
      verified,
      firstBuyAt: Math.min(...list.map((b) => b.at)),
      avgEntryPriceSol: tokens > 0 ? sol / tokens : 0,
      reason: verified ? `${verified} verified wallet${verified > 1 ? "s" : ""} bought${wallets.length > verified ? ` (+${wallets.length - verified} watched)` : ""}` : `${wallets.length} watched wallets bought the same token`,
    });
  }
  return out.sort((a, b) => b.verified - a.verified || b.wallets.length - a.wallets.length);
}

/** Too late to copy when the price has already run this far past their entry. */
export const MAX_CHASE = 0.3;

export function tooLate(signal: CopySignal, priceSol: number): boolean {
  return signal.avgEntryPriceSol > 0 && priceSol > signal.avgEntryPriceSol * (1 + MAX_CHASE);
}
