// Entry checks that need data (v3): 1-minute candles (our trade tape for
// curve tokens, GeckoTerminal for pools), distinct buyers, holders, bundles,
// dev selling; and fast prices for open positions (trade tape, then Jupiter).

import type { DexPair } from "./dexscreener.js";
import { bundleShare, candlesFrom, devSold, originOf, tradesOf, uniqueBuyers } from "./tape.js";
import { top10HolderShare } from "./rpc.js";
import { entryTiming, rugVerdict, type Bar1m } from "./strategy.js";

let gtCalls: number[] = [];
/** GeckoTerminal: 30 calls a minute on the free API. */
async function geckoCandles(pool: string): Promise<Bar1m[]> {
  const now = Date.now();
  gtCalls = gtCalls.filter((t) => now - t < 60_000);
  if (gtCalls.length >= 25) return [];
  gtCalls.push(now);
  try {
    const res = await fetch(`https://api.geckoterminal.com/api/v2/networks/solana/pools/${pool}/ohlcv/minute?aggregate=1&limit=20&currency=token`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(8_000) });
    if (!res.ok) return [];
    const j = (await res.json()) as { data?: { attributes?: { ohlcv_list?: number[][] } } };
    return (j.data?.attributes?.ohlcv_list ?? []).map((r) => ({ t: r[0]! * 1000, o: r[1]!, h: r[2]!, l: r[3]!, c: r[4]! })).sort((a, b) => a.t - b.t);
  } catch {
    return [];
  }
}

export interface EntryFeatures {
  candleSource: "tape" | "geckoterminal" | "none";
  candles: number;
  uniqueBuyers2m: number | null;
  timingOk: boolean;
  timing: string;
  top10Share: number | null;
  bundleShare: number | null;
  devSold: boolean;
  rugOk: boolean;
  rug: string;
}

/** Every v3 entry check for one candidate. */
export async function checkEntry(pair: DexPair, now = Date.now()): Promise<EntryFeatures> {
  const mint = pair.baseToken.address;
  const trades = tradesOf(mint);
  const tapeCandles = candlesFrom(trades);
  let candles: Bar1m[] = tapeCandles;
  let source: EntryFeatures["candleSource"] = tapeCandles.length >= 5 ? "tape" : "none";
  if (source === "none") {
    candles = await geckoCandles(pair.pairAddress);
    source = candles.length ? "geckoterminal" : "none";
  }
  const buyers = trades.length ? uniqueBuyers(trades, now - 120_000) : null;
  const timing = entryTiming(candles, buyers);
  const o = originOf(mint);
  const top10 = await top10HolderShare(mint);
  const bundle = o && trades.length ? bundleShare(trades, o.at, o.creator) : null;
  const dev = o ? devSold(trades, o.creator) : false;
  const rug = rugVerdict({ top10Share: top10, bundleShare: bundle, devSold: dev });
  return { candleSource: source, candles: candles.length, uniqueBuyers2m: buyers, timingOk: timing.ok, timing: timing.reason, top10Share: top10, bundleShare: bundle, devSold: dev, rugOk: rug.ok, rug: rug.reason };
}

/** Jupiter's price API, converted to SOL per token. */
export async function jupiterPricesSol(mints: string[], solUsd: number | null): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!mints.length || !solUsd) return out;
  try {
    const res = await fetch(`https://lite-api.jup.ag/price/v3?ids=${mints.slice(0, 50).join(",")}`, { signal: AbortSignal.timeout(5_000) });
    if (!res.ok) return out;
    const j = (await res.json()) as Record<string, { usdPrice?: number } | null>;
    for (const m of mints) {
      const p = j[m]?.usdPrice;
      if (typeof p === "number" && p > 0) out.set(m, p / solUsd);
    }
  } catch {
    // fall back to DexScreener on the main tick
  }
  return out;
}
