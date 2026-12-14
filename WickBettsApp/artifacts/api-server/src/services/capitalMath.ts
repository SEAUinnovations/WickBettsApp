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

/**
 * Equity a LIVE account's bot trades with. With no bot balance set it's the
 * broker's equity. With one set, the bot works from that amount plus what it
 * has made or lost since it was set, never more than the broker really holds.
 * Demo / paper capital never feeds into this.
 */
export function liveTradingEquity(brokerEquity: number, liveCapitalUsd: number | null | undefined, pnlSinceSet: number, openPnl: number): number {
  if (liveCapitalUsd === null || liveCapitalUsd === undefined || !(liveCapitalUsd > 0)) return brokerEquity;
  return Math.max(0, Math.min(brokerEquity, liveCapitalUsd + pnlSinceSet + openPnl));
}

/** A live bot balance must be a positive amount up to $10,000,000, or null to use the whole broker balance. */
export function parseLiveCapital(v: unknown): { ok: true; value: number | null } | { ok: false; error: string } {
  if (v === null || v === "" || v === undefined) return { ok: true, value: null };
  const n = Number(v);
  if (!Number.isFinite(n) || n < 50 || n > 10_000_000) return { ok: false, error: "Live bot balance must be between $50 and $10,000,000, or empty to use the whole broker balance." };
  return { ok: true, value: Math.round(n * 100) / 100 };
}
