// SPX index data for the 0DTE model (Yahoo: ^GSPC 5-minute bars, ^VIX daily).
// Alpaca has no index option data, so SPX 0DTE lanes price contracts with the
// Black-Scholes model in zeroDte.ts from these.

import { YAHOO_HEADERS } from "../httpHeaders.js";
import { YAHOO_HOSTS } from "../intradayData.js";
import { nyDate, type Bar5 } from "./zeroDte.js";

export async function yahooChart(symbol: string, interval: string, range: string): Promise<Bar5[]> {
  let last: unknown = null;
  for (const host of YAHOO_HOSTS) {
    try {
      const res = await fetch(`https://${host}/v8/finance/chart/${encodeURIComponent(symbol)}?range=${range}&interval=${interval}&includePrePost=false`, { headers: YAHOO_HEADERS, signal: AbortSignal.timeout(15_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status} from ${host}`);
      const j: any = await res.json();
      const r = j?.chart?.result?.[0];
      const ts: number[] = r?.timestamp ?? [];
      const q = r?.indicators?.quote?.[0] ?? {};
      const out: Bar5[] = [];
      for (let i = 0; i < ts.length; i++) {
        const [o, h, l, c] = [q.open?.[i], q.high?.[i], q.low?.[i], q.close?.[i]];
        if ([o, h, l, c].every((v) => typeof v === "number" && v > 0)) out.push({ t: ts[i]! * 1000, o, h, l, c });
      }
      if (out.length) return out;
      throw new Error(`no bars from ${host}`);
    } catch (err) {
      last = err;
    }
  }
  throw new Error(`SPX data unavailable: ${last instanceof Error ? last.message : String(last)}`);
}

let vixCache: { at: number; byDate: Map<string, number> } | null = null;
/** Daily VIX closes by New York date (cached 30 min). */
export async function vixByDate(): Promise<Map<string, number>> {
  if (vixCache && Date.now() - vixCache.at < 30 * 60_000) return vixCache.byDate;
  const vix = await yahooChart("^VIX", "1d", "6mo");
  vixCache = { at: Date.now(), byDate: new Map(vix.map((b) => [nyDate(b.t), b.c])) };
  return vixCache.byDate;
}

/** Prior trading day's VIX close: what was known at the open (no look-ahead). */
export async function vixFor(date: string): Promise<number | null> {
  const m = await vixByDate();
  const prev = [...m.keys()].filter((d) => d < date).sort().pop();
  return prev ? m.get(prev) ?? null : null;
}
