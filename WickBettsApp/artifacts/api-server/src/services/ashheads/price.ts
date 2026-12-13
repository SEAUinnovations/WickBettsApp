// SOL/USD for mint quotes. Prices are set in dollars and paid in SOL at the
// live rate: Coinbase spot first, Kraken as a fallback, cached for 30 s.

import { LAMPORTS_PER_SOL } from "../crypto/solana.js";
import { config } from "./config.js";

let cache: { at: number; usd: number; source: string } | null = null;

async function getJson(url: string): Promise<unknown> {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 6_000);
  try {
    const r = await fetch(url, { signal: ctrl.signal, headers: { "User-Agent": "WickBetts/1.0" } });
    if (!r.ok) throw new Error(`${r.status}`);
    return await r.json();
  } finally {
    clearTimeout(t);
  }
}

export async function solUsd(): Promise<{ usd: number; source: string }> {
  // Devnet / local testing only: a fixed price. Ignored on mainnet.
  const fixed = Number(process.env.ASHHEAD_TEST_SOL_USD);
  if (fixed > 0 && config().network !== "mainnet") return { usd: fixed, source: "ASHHEAD_TEST_SOL_USD" };
  if (cache && Date.now() - cache.at < 30_000) return cache;
  const sources: Array<[string, () => Promise<number>]> = [
    ["Coinbase", async () => Number(((await getJson("https://api.coinbase.com/v2/prices/SOL-USD/spot")) as { data?: { amount?: string } }).data?.amount)],
    [
      "Kraken",
      async () => {
        const j = (await getJson("https://api.kraken.com/0/public/Ticker?pair=SOLUSD")) as { result?: Record<string, { c?: string[] }> };
        return Number(Object.values(j.result ?? {})[0]?.c?.[0]);
      },
    ],
  ];
  for (const [source, run] of sources) {
    try {
      const usd = await run();
      if (Number.isFinite(usd) && usd > 1 && usd < 100_000) {
        cache = { at: Date.now(), usd, source };
        return cache;
      }
    } catch {
      // next source
    }
  }
  throw new Error("Couldn't get a SOL price right now; try again in a minute");
}

/** Dollars → lamports at `usdPerSol`, rounded up to the next 0.0001 SOL. */
export function usdToLamports(usd: number, usdPerSol: number): bigint {
  const step = LAMPORTS_PER_SOL / 10_000;
  return BigInt(Math.ceil((usd / usdPerSol) * LAMPORTS_PER_SOL / step) * step);
}
