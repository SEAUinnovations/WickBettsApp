// Pump.fun bonding-curve and pool math for paper fills and progress.
// The curve is constant-product on virtual reserves: vSol × vTokens = k,
// starting at 30 SOL × 1,073,000,000 tokens; 793,100,000 tokens are sold on
// the curve before the token graduates to PumpSwap.

export const CURVE = {
  initialVirtualSol: 30,
  initialVirtualTokens: 1_073_000_000,
  initialRealTokens: 793_100_000,
  /** Pump.fun bonding-curve trading fee (protocol + creator), approx. */
  curveFeePct: 1.25,
  /** PumpSwap pool fee, approx. */
  ammFeePct: 0.3,
  /** PumpPortal Local API fee. */
  apiFeePct: 0.5,
} as const;

const K = CURVE.initialVirtualSol * CURVE.initialVirtualTokens;

/** Bonding-curve progress 0–100 from the virtual token reserve. */
export function bondingPct(vTokens: number): number {
  const realLeft = vTokens - (CURVE.initialVirtualTokens - CURVE.initialRealTokens);
  const pct = (1 - realLeft / CURVE.initialRealTokens) * 100;
  return Math.round(Math.min(100, Math.max(0, pct)) * 10) / 10;
}

/** Virtual reserves implied by a curve price (SOL per token). */
export function reservesFromPrice(priceSol: number): { vSol: number; vTokens: number } {
  const vSol = Math.sqrt(K * priceSol);
  return { vSol, vTokens: K / vSol };
}

export interface Fill {
  /** Tokens received (buy) or sold (sell). */
  tokens: number;
  /** SOL paid in (buy, incl. fees) or received (sell, after fees). */
  sol: number;
  /** Effective SOL per token. */
  avgPrice: number;
  /** Price impact vs the starting price, %. */
  impactPct: number;
}

/**
 * Simulated buy of `sol` SOL against a constant-product pool.
 * pool: "curve" uses the bonding-curve reserves implied by price;
 * "amm" uses the pool's SOL liquidity (DexScreener's liquidity.quote).
 */
export function simulateBuy(
  sol: number,
  priceSol: number,
  pool: { kind: "curve" } | { kind: "amm"; solLiquidity: number },
  priorityFeeSol = 0,
): Fill {
  const feePct = (pool.kind === "curve" ? CURVE.curveFeePct : CURVE.ammFeePct) + CURVE.apiFeePct;
  const net = sol * (1 - feePct / 100);
  const { x, y } = reserves(priceSol, pool);
  const tokens = y - (x * y) / (x + net);
  const spent = sol + priorityFeeSol;
  const avgPrice = spent / tokens;
  return { tokens, sol: spent, avgPrice, impactPct: (avgPrice / priceSol - 1) * 100 };
}

/** Simulated sell of `tokens` against a constant-product pool. */
export function simulateSell(
  tokens: number,
  priceSol: number,
  pool: { kind: "curve" } | { kind: "amm"; solLiquidity: number },
  priorityFeeSol = 0,
): Fill {
  const feePct = (pool.kind === "curve" ? CURVE.curveFeePct : CURVE.ammFeePct) + CURVE.apiFeePct;
  const { x, y } = reserves(priceSol, pool);
  const gross = x - (x * y) / (y + tokens);
  const sol = Math.max(0, gross * (1 - feePct / 100) - priorityFeeSol);
  const avgPrice = tokens > 0 ? sol / tokens : 0;
  return { tokens, sol, avgPrice, impactPct: priceSol > 0 ? (1 - avgPrice / priceSol) * 100 : 0 };
}

function reserves(priceSol: number, pool: { kind: "curve" } | { kind: "amm"; solLiquidity: number }): { x: number; y: number } {
  if (pool.kind === "curve") {
    const r = reservesFromPrice(priceSol);
    return { x: r.vSol, y: r.vTokens };
  }
  // AMM: SOL side = liquidity in SOL; token side follows from the price.
  const x = Math.max(pool.solLiquidity, 1e-9);
  return { x, y: x / priceSol };
}
