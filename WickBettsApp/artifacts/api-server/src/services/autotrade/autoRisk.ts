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
//   setup edge (setupScore.ts)  sized by how good the setup is: half size at the
//                     risk setting's edge bar, full size from an edge of +0.6, and
//                     never above half the Kelly fraction its win odds justify
// The final % is never above the account's own setting or the 3% ceiling.
//
// Your own setup wins (owner, Dec 17). A setting you changed from the risk profile's
// default (risk % or a fixed $ amount, session loss limit, open trades) is used as is:
// the engine no longer swaps it for the cash tier. Its protections still apply on top:
// drawdown and losing-streak cuts, setup-edge and half-Kelly sizing, costs in the stop,
// the margin buffer, and open risk never above the session loss limit. Settings left at
// the profile's default still follow the cash tiers.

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

/**
 * Aggressive profile under the engine: keeps 10% while the account is small,
 * steps down as it grows so a big run isn't given back. One trade at a time
 * under $1,000, so open risk never passes one trade's worth.
 */
export const AGGRESSIVE_TIERS: AutoTier[] = [
  { upTo: 1_000, riskPct: 10, maxOpen: 1 },
  { upTo: 5_000, riskPct: 7.5, maxOpen: 2 },
  { upTo: 20_000, riskPct: 5, maxOpen: 2 },
  { upTo: Infinity, riskPct: 3, maxOpen: 3 },
];

export type AutoMode = "standard" | "aggressive";

export interface ModeSpec {
  tiers: AutoTier[];
  maxRiskPct: number;
  /** Session loss limit in full losses at the tier's risk. */
  sessionLosses: number;
  /** Drawdown from peak (%) → risk scale; at or past the last step, halt. */
  drawdownSteps: Array<{ atPct: number; factor: number }>;
  haltAtPct: number;
  /** Losses in a row that halve the risk. */
  streakLosses: number;
  /** Open risk budget as a multiple of one trade at the tier's risk (standard: fixed 4% of cash). */
  openRiskPct: (tierRiskPct: number, maxOpen: number) => number;
}

export const MODES: Record<AutoMode, ModeSpec> = {
  standard: {
    tiers: AUTO_TIERS,
    maxRiskPct: AUTO_LIMITS.maxRiskPct,
    sessionLosses: AUTO_LIMITS.sessionLosses,
    drawdownSteps: [{ atPct: 10, factor: 0.5 }, { atPct: 20, factor: 0.25 }],
    haltAtPct: 30,
    streakLosses: AUTO_LIMITS.streakLosses,
    openRiskPct: () => AUTO_LIMITS.maxOpenRiskPct,
  },
  aggressive: {
    tiers: AGGRESSIVE_TIERS,
    maxRiskPct: 10,
    // Two full losers end the session (20% at 10%), not three (30%).
    sessionLosses: 2,
    drawdownSteps: [{ atPct: 20, factor: 0.5 }, { atPct: 35, factor: 0.25 }],
    haltAtPct: 50,
    // Two losses in a row halve the size until a win.
    streakLosses: 2,
    openRiskPct: (r, n) => r * n,
  },
};

export function tierFor(cash: number, mode: AutoMode = "standard"): AutoTier {
  const tiers = MODES[mode].tiers;
  return tiers.find((t) => cash < t.upTo) ?? tiers[tiers.length - 1]!;
}

/** Drawdown from the peak cash, as a % (0 at or above the peak). */
export function drawdownPct(cash: number, peak: number | null | undefined): number {
  if (!peak || !(peak > 0) || cash >= peak) return 0;
  return ((peak - cash) / peak) * 100;
}

/** Risk scale for a drawdown: 1, ½, ¼, or 0 (no new trades). */
export function drawdownFactor(ddPct: number, mode: AutoMode = "standard"): number {
  const m = MODES[mode];
  if (ddPct >= m.haltAtPct) return 0;
  let f = 1;
  for (const st of m.drawdownSteps) if (ddPct >= st.atPct) f = st.factor;
  return f;
}

export function streakFactor(lossesInARow: number, mode: AutoMode = "standard"): number {
  return lossesInARow >= MODES[mode].streakLosses ? 0.5 : 1;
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

/** Which of the account's settings were changed from the risk profile's defaults. */
export interface CustomSettings {
  riskPct?: boolean;
  sessionLoss?: boolean;
  maxOpen?: boolean;
}

/**
 * Settings the account set itself: a risk % other than the profile's, any fixed $ risk,
 * a session loss limit or open-trade count other than the profile's. Pure.
 */
export function customSettings(
  acct: { riskPerTradePct: number; riskPerTradeAmount?: number | null; maxDailyLossPct: number; maxOpenPositions: number },
  defaults: { riskPerTradePct: number; maxDailyLossPct: number; maxOpenPositions: number },
): CustomSettings {
  const diff = (a: number, b: number) => Math.abs(a - b) > 1e-9;
  return {
    riskPct: (acct.riskPerTradeAmount ?? 0) > 0 || diff(acct.riskPerTradePct, defaults.riskPerTradePct),
    sessionLoss: diff(acct.maxDailyLossPct, defaults.maxDailyLossPct),
    maxOpen: diff(acct.maxOpenPositions, defaults.maxOpenPositions),
  };
}

export function autoRiskPlan(x: {
  cash: number;
  /** Closed cash (no open P&L) the drawdown is measured on; defaults to `cash`. */
  ddCash?: number | null;
  peakCash: number | null | undefined;
  lossesInARow: number;
  /** The account's own risk % setting (after its profile): the engine never goes above it. */
  settingPct: number;
  /** The account's own session loss limit %: the engine never goes above it. */
  settingSessionLossPct: number;
  /** The account's own max open positions. */
  settingMaxOpen: number;
  /** "aggressive" for the Aggressive risk profile; standard otherwise. */
  mode?: AutoMode;
  /** Settings the account changed from its profile's default: these are used as set, not tiered. */
  custom?: CustomSettings;
}): AutoRiskPlan {
  const mode = x.mode ?? "standard";
  const m = MODES[mode];
  const tier = tierFor(x.cash, mode);
  const c = x.custom ?? {};
  const ownRisk = !!c.riskPct && x.settingPct > 0;
  const base = ownRisk ? Math.min(x.settingPct, m.maxRiskPct) : Math.min(tier.riskPct, x.settingPct > 0 ? x.settingPct : tier.riskPct, m.maxRiskPct);
  const dd = drawdownPct(x.ddCash ?? x.cash, x.peakCash);
  const ddF = drawdownFactor(dd, mode);
  const stF = streakFactor(x.lossesInARow, mode);
  const riskPct = round2(base * ddF * stF);
  const ownSession = !!c.sessionLoss && x.settingSessionLossPct > 0;
  const sessionLossPct = round2(ownSession ? x.settingSessionLossPct : Math.min(x.settingSessionLossPct, base * m.sessionLosses));
  // Open trades: the tier's count (or your own), the setting, and what the open-risk budget allows at
  // this risk. With your own count, open risk may use up to the session loss limit, never more.
  const ownOpen = !!c.maxOpen && x.settingMaxOpen > 0;
  const budget = ownOpen ? Math.max(m.openRiskPct(base, tier.maxOpen), sessionLossPct) : m.openRiskPct(base, tier.maxOpen);
  const byBudget = riskPct > 0 ? Math.max(1, Math.floor(budget / riskPct + 1e-9)) : 0;
  const maxOpen = Math.max(0, Math.min(ownOpen ? x.settingMaxOpen : tier.maxOpen, x.settingMaxOpen, byBudget));
  const parts = ownRisk
    ? [`${mode === "aggressive" ? "aggressive, " : ""}your ${base}% setting`]
    : [`${mode === "aggressive" ? "aggressive, " : ""}cash ${x.cash.toFixed(2)} → ${tier.riskPct}% tier`];
  if (!ownRisk && base < tier.riskPct) parts.push(`setting ${base}%`);
  if (ownSession) parts.push(`your ${sessionLossPct}% session limit`);
  if (ownOpen) parts.push(maxOpen < x.settingMaxOpen ? `${maxOpen} of your ${x.settingMaxOpen} open (session limit caps open risk)` : `your ${maxOpen} open`);
  if (ddF < 1) parts.push(`down ${dd.toFixed(1)}% from peak ×${ddF}`);
  if (stF < 1) parts.push(`${x.lossesInARow} losses in a row ×${stF}`);
  const block =
    ddF === 0
      ? `Auto risk: down ${dd.toFixed(1)}% from the peak cash (${(x.peakCash ?? 0).toFixed(2)}); no new trades. Clear the halt to start a new peak.`
      : null;
  return { riskPct, tierRiskPct: tier.riskPct, maxOpen, sessionLossPct, drawdownPct: round2(dd), lossesInARow: x.lossesInARow, note: `auto risk ${riskPct}% (${parts.join(", ")})`, block };
}

/**
 * Cash a market needs before the bot trades it at all. Emptied Dec 16 (owner): a fixed $500
 * floor skipped a NAS100 setup on a $150 account whose minimum lot risked well under 1%. The
 * sizing check (risk per trade, minimum lot) and the 1:500 margin cap decide instead.
 */
export const MARKET_MIN_CASH: Record<string, number> = {};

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
    return { ok: false, reason: `Spread is ${(share * 100).toFixed(0)}% of the stop (max ${AUTO_LIMITS.maxSpreadOfStop * 100}%), skipped` };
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
  /**
   * Live session start as read from the broker, never edited afterwards: the session's P&L is
   * equity − startEquity − deposits/withdrawals since `at`, recomputed every pass from the
   * recorded transfers, so money moved in or out can never make a session look negative.
   */
  session?: { key: string; startEquity: number; at: string };
}

/** Session start that money moved in or out doesn't touch: the raw start plus the net transfers since. Pure. */
export function sessionStartWithFlows(startEquity: number, netFlowsSince: number): number {
  return Math.round((startEquity + netFlowsSince) * 100) / 100;
}

export function riskStateOf(v: unknown): RiskState {
  return v && typeof v === "object" ? (v as RiskState) : {};
}

export const autoOn = (s: RiskState) => s.auto !== false;

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * A drawdown halt lifts on its own once the closed cash is back to no worse than
 * ½ size (standard: under 20% down; aggressive: under 35%), e.g. after hand trades
 * win the money back. Pure; autoRisk.test.ts.
 */
export function drawdownHaltLiftable(cash: number, peak: number | null | undefined, mode: AutoMode = "standard"): boolean {
  return drawdownFactor(drawdownPct(cash, peak), mode) >= 0.5;
}

/** Edge at which a setup earns full size under the engine. */
export const EDGE_FULL_SIZE = 0.6;

/**
 * Size from the setup edge (setupScore.ts): scale 0.5 at the profile's minimum edge,
 * rising to 1 at EDGE_FULL_SIZE; and a cap of half the Kelly fraction, in % of cash:
 * f* = (p·RR − (1 − p)) / RR. A setup with no positive Kelly gets 0.
 */
export function edgeSizing(r: { e: number; p: number }, rr: number, minE: number): { scale: number; kellyCapPct: number; note: string } {
  const span = Math.max(0.05, EDGE_FULL_SIZE - minE);
  const scale = Math.max(0.5, Math.min(1, 0.5 + (0.5 * (r.e - minE)) / span));
  const R = rr > 0 ? rr : 2;
  const kelly = (r.p * R - (1 - r.p)) / R;
  const kellyCapPct = Math.max(0, kelly * 50);
  return { scale, kellyCapPct, note: `edge size ${Math.round(scale * 100)}%, half-Kelly cap ${kellyCapPct.toFixed(1)}%` };
}
