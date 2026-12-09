// Pure helpers for starting capital (capital.ts). Tested in capitalMath.test.ts.

/** Pure: capital-based equity. */
export function capitalEquity(startUsd: number, realizedUsd: number, openPnlUsd: number): number {
  return Math.round((startUsd + realizedUsd + openPnlUsd) * 100) / 100;
}

/** Pure: is this risk_block message a "too big for the account" skip? */
export function isSizeSkip(message: string): boolean {
  return /minimum [\d.]+ lot would risk|^1 \S+ risks \$/i.test(message);
}

/**
 * Pure: options budget for one entry. A contract may use at most half the
 * account, and only what isn't already tied up in open positions.
 */
export function optionsEntryBudget(equity: number, openCost: number): number {
  return Math.max(0, Math.min(equity * 0.5, equity - openCost));
}
