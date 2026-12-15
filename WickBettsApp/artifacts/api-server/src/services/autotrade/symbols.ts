// The only instruments the auto-trader may trade, with the aliases brokers
// commonly use for them on TradeLocker. Pure, no imports.

export const ALLOWED_SYMBOLS = ["NAS100", "US30", "SPX500", "XAUUSD", "XAGUSD", "GBPJPY", "EURUSD", "GBPUSD", "USDJPY", "AUDUSD", "USDCAD", "USDCHF", "NZDUSD", "BTCUSD", "ETHUSD", "SOLUSD"] as const;
export type CanonSymbol = (typeof ALLOWED_SYMBOLS)[number];

export type AssetClass = "index" | "metal" | "fx" | "crypto";

export interface SymbolSpec {
  label: string;
  assetClass: AssetClass;
  /** Currency the price (and therefore P&L) is quoted in. */
  quoteCurrency: string;
  /** Names to try on the broker, most likely first. Matching ignores case and punctuation. */
  aliases: string[];
  /**
   * Fallback units per 1.00 lot when TradeLocker doesn't report one.
   * Index CFD contract sizes differ by broker (often 1 or 10 per point), so
   * the UI shows the detected value and lets you override it.
   */
  defaultContractSize: number;
}

export const SYMBOL_SPECS: Record<CanonSymbol, SymbolSpec> = {
  NAS100: { label: "Nasdaq 100", assetClass: "index", quoteCurrency: "USD", aliases: ["NAS100", "US100", "USTEC", "NDX100", "NAS100CASH", "NQ100", "USTECH"], defaultContractSize: 1 },
  US30: { label: "Dow 30", assetClass: "index", quoteCurrency: "USD", aliases: ["US30", "DJ30", "DOW30", "WS30", "US30CASH", "DJI30"], defaultContractSize: 1 },
  SPX500: { label: "S&P 500", assetClass: "index", quoteCurrency: "USD", aliases: ["SPX500", "US500", "SP500", "SPX", "US500CASH", "USA500"], defaultContractSize: 1 },
  XAUUSD: { label: "Gold", assetClass: "metal", quoteCurrency: "USD", aliases: ["XAUUSD", "GOLD"], defaultContractSize: 100 },
  XAGUSD: { label: "Silver", assetClass: "metal", quoteCurrency: "USD", aliases: ["XAGUSD", "SILVER"], defaultContractSize: 5000 },
  GBPJPY: { label: "GBP/JPY", assetClass: "fx", quoteCurrency: "JPY", aliases: ["GBPJPY"], defaultContractSize: 100000 },
  // Major FX pairs (Dec 14): small sizes for small accounts. Demo-only until proven (DEMO_PROOF_SYMBOLS).
  EURUSD: { label: "EUR/USD", assetClass: "fx", quoteCurrency: "USD", aliases: ["EURUSD"], defaultContractSize: 100000 },
  GBPUSD: { label: "GBP/USD", assetClass: "fx", quoteCurrency: "USD", aliases: ["GBPUSD"], defaultContractSize: 100000 },
  USDJPY: { label: "USD/JPY", assetClass: "fx", quoteCurrency: "JPY", aliases: ["USDJPY"], defaultContractSize: 100000 },
  AUDUSD: { label: "AUD/USD", assetClass: "fx", quoteCurrency: "USD", aliases: ["AUDUSD"], defaultContractSize: 100000 },
  USDCAD: { label: "USD/CAD", assetClass: "fx", quoteCurrency: "CAD", aliases: ["USDCAD"], defaultContractSize: 100000 },
  USDCHF: { label: "USD/CHF", assetClass: "fx", quoteCurrency: "CHF", aliases: ["USDCHF"], defaultContractSize: 100000 },
  NZDUSD: { label: "NZD/USD", assetClass: "fx", quoteCurrency: "USD", aliases: ["NZDUSD"], defaultContractSize: 100000 },
  // Crypto CFDs: usually 1 coin per lot and open 24/7; check GenesisFX's specs.
  BTCUSD: { label: "Bitcoin", assetClass: "crypto", quoteCurrency: "USD", aliases: ["BTCUSD", "BTCUSDT", "BITCOIN", "BTC"], defaultContractSize: 1 },
  ETHUSD: { label: "Ethereum", assetClass: "crypto", quoteCurrency: "USD", aliases: ["ETHUSD", "ETHUSDT", "ETHEREUM", "ETH"], defaultContractSize: 1 },
  SOLUSD: { label: "Solana", assetClass: "crypto", quoteCurrency: "USD", aliases: ["SOLUSD", "SOLUSDT", "SOLANA", "SOL"], defaultContractSize: 1 },
};

export const INDEX_SYMBOLS: CanonSymbol[] = ["NAS100", "US30", "SPX500"];
/** Major FX pairs added Dec 14 2026. */
export const FX_MAJORS: CanonSymbol[] = ["EURUSD", "GBPUSD", "USDJPY", "AUDUSD", "USDCAD", "USDCHF", "NZDUSD"];
/**
 * Markets a LIVE account may trade only after the demo has proven the lane with
 * real trades (pipeline.demoProof). Until then they trade on demo only.
 */
export const DEMO_PROOF_SYMBOLS: CanonSymbol[] = [...FX_MAJORS];
/** Playbooks a LIVE account trades only after the demo has proven the lane (same rule). */
export const DEMO_PROOF_PLAYBOOKS: string[] = ["scalp_5m", "asia_reversal_5m"];
export const CRYPTO_SYMBOLS: CanonSymbol[] = ["BTCUSD", "ETHUSD", "SOLUSD"];

/** Crypto trades around the clock, weekends included. */
export const trades247 = (sym: CanonSymbol) => SYMBOL_SPECS[sym].assetClass === "crypto";

export function normalizeName(s: string): string {
  return s.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/** Maps any alias (or a broker name like "US500.cash") to its canonical symbol. */
export function canonicalSymbol(input: string): CanonSymbol | null {
  const n = normalizeName(input);
  for (const sym of ALLOWED_SYMBOLS) {
    if (SYMBOL_SPECS[sym].aliases.some((a) => normalizeName(a) === n)) return sym;
  }
  return null;
}

/**
 * Picks the broker instrument for a canonical symbol from the broker's list
 * of names: exact alias first, then an alias followed by a suffix
 * (e.g. "XAUUSD.r", "US30.cash"), in alias order.
 */
export function matchBrokerName(sym: CanonSymbol, brokerNames: string[]): string | null {
  const normalized = brokerNames.map((name) => ({ name, n: normalizeName(name) }));
  for (const alias of SYMBOL_SPECS[sym].aliases) {
    const a = normalizeName(alias);
    const exact = normalized.find((b) => b.n === a);
    if (exact) return exact.name;
  }
  for (const alias of SYMBOL_SPECS[sym].aliases) {
    const a = normalizeName(alias);
    const prefixed = normalized.find((b) => b.n.startsWith(a) && b.n.length <= a.length + 4);
    if (prefixed) return prefixed.name;
  }
  return null;
}

/**
 * How to convert 1 unit of quote currency into account currency, given a
 * lookup of mid prices by normalized pair name. Returns null if no pair
 * covers the conversion.
 *   quote == account           → 1
 *   ACCOUNT/QUOTE pair (USDJPY) → 1 / price
 *   QUOTE/ACCOUNT pair (JPYUSD) → price
 */
export function quoteToAccountRate(
  quote: string,
  account: string,
  midByPair: (pair: string) => number | null,
): number | null {
  const q = quote.toUpperCase();
  const a = account.toUpperCase();
  if (q === a) return 1;
  const inverse = midByPair(`${a}${q}`);
  if (inverse && inverse > 0) return 1 / inverse;
  const direct = midByPair(`${q}${a}`);
  if (direct && direct > 0) return direct;
  return null;
}
