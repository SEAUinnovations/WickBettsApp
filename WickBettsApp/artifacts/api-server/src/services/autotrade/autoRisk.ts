// Auto risk engine: sets each trade's risk from the account's real cash.
// Pure, no I/O (autoRisk.test.ts). Applies to demo and live the same way, so a
// demo's record is a fair preview of live.
//
// Cash only: trade credit is never counted (accountFunds.ts). Margin (credit
// included) only decides how much the account can carry, with a 50% buffer.
//
//   cash              risk/trade   open trades
//   under $500        2%           1
//   $500–2,000        1.5%         2
//   $2,000–10,000     1%           3
//   over $10,000      0.75%        4
//
// Then:
//   drawdown from peak cash   10% → ½ risk, 20% → ¼ risk, 30% → no new trades
//   3+ losses in a row        ½ risk until a win
//   session loss limit        3 full losses at the tier's risk (never above the setting)
//   all open risk             ≤ 4% of cash
//   spread                    skip when spread > 15% of the stop distance
//   costs                     sizing counts spread + slippage (10% of the stop) as loss
//   minimum lot too big       skip (never round up)
// The final % is never above the account's own setting or the 3% ceiling.

export interface AutoTier {
  /** Applies while cash is below this. */
  upTo: number;
  riskPct: number;
  maxOpen: number;
}

export const AUTO_TIERS: AutoTier[] = [
  { upTo: 500, riskPct: 2, maxOpen: 1 },
  { upTo: 2_000, riskPct: 1.5, maxOpen: 2 },
  { upTo: 10_000, riskPct: 1, maxOpen: 3 },
  { upTo: Infinity, riskPct: 0.75, maxOpen: 4 },
];

export const AUTO_LIMITS = {
  /** Never above this per trade, whatever the settings say. */
  maxRiskPct: 3,
  /** Sum of risk across open trades, % of cash. */
  maxOpenRiskPct: 4,
  /** Session loss limit = this many full losses at the tier's risk. */
  sessionLosses: 3,
  /** Skip when spread is more than this share of the stop distance. */
  maxSpreadOfStop: 0.15,
  /** Expected slippage on the stop, as a share of the stop distance. */
  slippageOfStop: 0.1,
  /** Share of free margin an order may use (the rest is a buffer). */
  marginUse: 0.5,
  /** Losses in a row that halve the risk. */
  streakLosses: 3,
} as const;

export function tierFor(cash: number): AutoTier {
  return AUTO_TIERS.find((t) => cash < t.upTo) ?? AUTO_TIERS[AUTO_TIERS.length - 1]!;
}

/** Drawdown from the peak cash, as a % (0 at or above the peak). */
export function drawdownPct(cash: number, peak: number | null | undefined): number {
  if (!peak || !(peak > 0) || cash >= peak) return 0;
  return ((peak - cash) / peak) * 100;
}

/** Risk scale for a drawdown: 1, ½, ¼, or 0 (no new trades). */
export function drawdownFactor(ddPct: number): number {
  if (ddPct >= 30) return 0;
  if (ddPct >= 20) return 0.25;
  if (ddPct >= 10) return 0.5;
  return 1;
}

export function streakFactor(lossesInARow: number): number {
  return lossesInARow >= AUTO_LIMITS.streakLosses ? 0.5 : 1;
}

/** Losses in a row at the end of a list of closed-trade P&Ls (oldest first). */
export function lossesInARow(pnls: Array<number | null | undefined>): number {
  let n = 0;
  for (let i = pnls.length - 1; i >= 0; i--) {
    const p = pnls[i];
    if (p === null || p === undefined) continue;
    if (p < 0) n++;
    else break;
  }
  return n;
}

export interface AutoRiskPlan {
  /** Final risk % per trade (0 = no new trades). */
  riskPct: number;
  /** The tier's risk before throttles. */
  tierRiskPct: number;
  maxOpen: number;
  sessionLossPct: number;
  drawdownPct: number;
  lossesInARow: number;
  /** Why the risk is what it is, for logs and the app. */
  note: string;
  /** Set when no new trades may open. */
  block: string | null;
}

export function autoRiskPlan(x: {
  cash: number;
  peakCash: number | null | undefined;
  lossesInARow: number;
  /** The account's own risk % setting (after its profile): the engine never goes above it. */
  settingPct: number;
  /** The account's own session loss limit %: the engine never goes above it. */
  settingSessionLossPct: number;
  /** The account's own max open positions. */
  settingMaxOpen: number;
}): AutoRiskPlan {
  const tier = tierFor(x.cash);
  const base = Math.min(tier.riskPct, x.settingPct > 0 ? x.settingPct : tier.riskPct, AUTO_LIMITS.maxRiskPct);
  const dd = drawdownPct(x.cash, x.peakCash);
  const ddF = drawdownFactor(dd);
  const stF = streakFactor(x.lossesInARow);
  const riskPct = round2(base * ddF * stF);
  const sessionLossPct = round2(Math.min(x.settingSessionLossPct, base * AUTO_LIMITS.sessionLosses));
  // Open trades: the tier's count, the setting, and what the open-risk budget allows at this risk.
  const byBudget = riskPct > 0 ? Math.max(1, Math.floor(AUTO_LIMITS.maxOpenRiskPct / riskPct + 1e-9)) : 0;
  const maxOpen = Math.max(0, Math.min(tier.maxOpen, x.settingMaxOpen, byBudget));
  const parts = [`cash ${x.cash.toFixed(2)} → ${tier.riskPct}% tier`];
  if (base < tier.riskPct) parts.push(`setting ${base}%`);
  if (ddF < 1) parts.push(`down ${dd.toFixed(1)}% from peak ×${ddF}`);
  if (stF < 1) parts.push(`${x.lossesInARow} losses in a row ×${stF}`);
  const block =
    ddF === 0
      ? `Auto risk: down ${dd.toFixed(1)}% from the peak cash (${(x.peakCash ?? 0).toFixed(2)}); no new trades. Resume the bot to start a new peak.`
      : null;
  return { riskPct, tierRiskPct: tier.riskPct, maxOpen, sessionLossPct, drawdownPct: round2(dd), lossesInARow: x.lossesInARow, note: `auto risk ${riskPct}% (${parts.join(", ")})`, block };
}

/** Cash a market needs before the bot trades it at all (the sizing check still applies above it). */
export const MARKET_MIN_CASH: Record<string, number> = { XAUUSD: 500, NAS100: 500 };

export function marketMinCheck(symbol: string, cash: number): { ok: true } | { ok: false; reason: string } {
  const min = MARKET_MIN_CASH[symbol];
  if (min === undefined || cash >= min) return { ok: true };
  return { ok: false, reason: `${symbol} needs at least ${min} cash in the account (has ${cash.toFixed(2)}), skipped` };
}

/** Stop distance the sizing should count: the stop plus spread and expected slippage. */
export function costedStop(stopDistance: number, spread: number): number {
  return stopDistance + Math.max(0, spread) + stopDistance * AUTO_LIMITS.slippageOfStop;
}

export function spreadCheck(spread: number, stopDistance: number): { ok: true } | { ok: false; reason: string } {
  if (!(stopDistance > 0) || !(spread >= 0)) return { ok: true };
  const share = spread / stopDistance;
  if (share > AUTO_LIMITS.maxSpreadOfStop) {
    return { ok: false, reason: `Auto risk: spread is ${(share * 100).toFixed(0)}% of the stop (max ${AUTO_LIMITS.maxSpreadOfStop * 100}%), skipped` };
  }
  return { ok: true };
}

/** Cash a market needs before the minimum lot fits the risk %. */
export function unlockBalance(lossAtMinLot: number, riskPct: number): number {
  if (!(riskPct > 0)) return Infinity;
  return lossAtMinLot / (riskPct / 100);
}

/**
 * Cash needed for a market at the auto tiers: the lowest cash whose tier risk
 * covers the minimum lot's loss. Walks the tiers, since bigger accounts risk a
 * smaller %. Infinity if no tier fits.
 */
export function autoUnlockBalance(lossAtMinLot: number): number {
  let lower = 0;
  for (const t of AUTO_TIERS) {
    const need = Math.max(lower, unlockBalance(lossAtMinLot, Math.min(t.riskPct, AUTO_LIMITS.maxRiskPct)));
    if (need < t.upTo) return Math.ceil(need);
    lower = t.upTo;
  }
  return Infinity;
}

/** Peak cash after this reading. */
export function nextPeak(peak: number | null | undefined, cash: number): number {
  return !peak || !(peak > 0) || cash > peak ? cash : peak;
}

export interface RiskState {
  /** Engine on (default true). */
  auto?: boolean;
  peakCash?: number;
  peakAt?: string;
}

export function riskStateOf(v: unknown): RiskState {
  return v && typeof v === "object" ? (v as RiskState) : {};
}

export const autoOn = (s: RiskState) => s.auto !== false;

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
