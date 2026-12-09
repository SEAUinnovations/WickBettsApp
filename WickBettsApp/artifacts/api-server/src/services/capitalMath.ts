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

/**
 * The day's starting equity for the daily loss limit and "today" P&L. If the
 * account's starting capital was reset today, the day starts at the reset
 * amount: an account row read just before the reset must never pair the old
 * broker balance with the new $500 (that looks like a 94% loss).
 */
export function dayStartFor(x: { today: string; equity: number; accountDayStart: number | null; accountDayStartDate: string | null; capital: { startUsd: number; resetDate: string } | null }): number {
  if (x.capital && x.capital.resetDate === x.today) {
    // Reset today: the day began at the reset amount (unless the day rolled after it, then at that roll).
    if (x.accountDayStartDate === x.today && x.accountDayStart !== null && x.accountDayStart <= x.capital.startUsd * 1.5) return x.accountDayStart;
    return x.capital.startUsd;
  }
  if (x.accountDayStartDate !== x.today || x.accountDayStart === null) return x.equity;
  return x.accountDayStart;
}
