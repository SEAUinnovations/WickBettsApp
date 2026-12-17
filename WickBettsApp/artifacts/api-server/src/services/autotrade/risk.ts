// Pure risk manager for the admin auto-trader. Every order goes through
// checkEntry() and sizePosition() before it can reach the broker. No I/O and
// no runtime imports, so it's unit tested directly (see risk.test.ts).

import type { Side } from "./strategy.js";

export interface RiskRules {
  riskPerTradePct: number;
  maxDailyLossPct: number;
  maxOpenPositions: number;
  maxTradesPerDay: number;
  maxLotsPerOrder: number;
  sessionStartUtc: string;
  sessionEndUtc: string;
}

export interface AccountSnapshot {
  equity: number;
  dayStartEquity: number;
  openPositions: number;
  /** Open positions on the symbol about to be traded. */
  openPositionsOnSymbol: number;
  tradesToday: number;
  halted: boolean;
}

export type Verdict = { ok: true } | { ok: false; reason: string };

/** Hard ceilings, whatever is saved in the settings. */
export const RISK_LIMITS = {
  maxRiskPerTradePct: 10,
  maxDailyLossPct: 30,
  maxOpenPositions: 10,
  maxTradesPerDay: 50,
  maxLotsPerOrder: 100,
} as const;

/**
 * The account's default risk % for a trade: a fixed money amount (if set)
 * converted at current equity, else the % setting. Capped at the hard limit,
 * so $1,000 on a $5,000 account risks 10%, not 20%.
 */
export function accountRiskPct(pct: number, amount: number | null | undefined, equity: number | null | undefined): number {
  const fromAmount = amount && amount > 0 && equity && equity > 0 ? (amount / equity) * 100 : null;
  return Math.min(fromAmount ?? pct, RISK_LIMITS.maxRiskPerTradePct);
}

/** Rejects settings outside sane bounds. Returns a list of problems. */
export function validateRules(r: RiskRules): string[] {
  const errs: string[] = [];
  const inRange = (v: number, lo: number, hi: number) => Number.isFinite(v) && v >= lo && v <= hi;
  if (!inRange(r.riskPerTradePct, 0.01, RISK_LIMITS.maxRiskPerTradePct))
    errs.push(`Risk per trade must be 0.01–${RISK_LIMITS.maxRiskPerTradePct}%`);
  if (!inRange(r.maxDailyLossPct, 0.1, RISK_LIMITS.maxDailyLossPct))
    errs.push(`Max daily loss must be 0.1–${RISK_LIMITS.maxDailyLossPct}%`);
  if (!Number.isInteger(r.maxOpenPositions) || !inRange(r.maxOpenPositions, 1, RISK_LIMITS.maxOpenPositions))
    errs.push(`Max open positions must be a whole number 1–${RISK_LIMITS.maxOpenPositions}`);
  if (!Number.isInteger(r.maxTradesPerDay) || !inRange(r.maxTradesPerDay, 1, RISK_LIMITS.maxTradesPerDay))
    errs.push(`Max trades per day must be a whole number 1–${RISK_LIMITS.maxTradesPerDay}`);
  if (!inRange(r.maxLotsPerOrder, 0.01, RISK_LIMITS.maxLotsPerOrder))
    errs.push(`Max lots per order must be 0.01–${RISK_LIMITS.maxLotsPerOrder}`);
  if (parseHHMM(r.sessionStartUtc) === null || parseHHMM(r.sessionEndUtc) === null)
    errs.push("Session times must be HH:MM (UTC)");
  return errs;
}

export function parseHHMM(s: string): number | null {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(s);
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/** True if `now` falls inside the UTC session window (handles overnight windows). */
export function inSession(now: Date, startUtc: string, endUtc: string): boolean {
  const s = parseHHMM(startUtc);
  const e = parseHHMM(endUtc);
  if (s === null || e === null) return false;
  const mins = now.getUTCHours() * 60 + now.getUTCMinutes();
  if (s === e) return true; // 24h
  return s < e ? mins >= s && mins < e : mins >= s || mins < e;
}

/**
 * Retail FX/CFD week: roughly Sunday 22:00 UTC to Friday 21:00 UTC. Skips
 * entries over the weekend and around the Sunday open, when spreads are
 * widest. Broker hours vary; this is a conservative default.
 */
export function fxWeekOpen(now: Date): boolean {
  const day = now.getUTCDay(); // 0 Sun … 6 Sat
  const mins = now.getUTCHours() * 60 + now.getUTCMinutes();
  if (day === 6) return false;
  if (day === 0) return mins >= 23 * 60; // give the Sunday open an hour to settle
  if (day === 5) return mins < 20 * 60 + 30; // stop opening trades before Friday close
  return true;
}

/** Loss from the day's starting equity as a % (positive = down). */
export function dailyDrawdownPct(equity: number, dayStartEquity: number): number {
  if (!(dayStartEquity > 0)) return 0;
  return ((dayStartEquity - equity) / dayStartEquity) * 100;
}

/** True once the daily loss limit is hit; the runner then halts and flattens. */
export function dailyLossBreached(rules: RiskRules, equity: number, dayStartEquity: number): boolean {
  return dailyDrawdownPct(equity, dayStartEquity) >= rules.maxDailyLossPct;
}

/** Gate checked before every new entry. */
export function checkEntry(rules: RiskRules, acct: AccountSnapshot, now: Date, opts: { trades247?: boolean; ignoreHours?: boolean } = {}): Verdict {
  if (acct.halted) return { ok: false, reason: "Bot is halted until you resume it" };
  if (!(acct.equity > 0)) return { ok: false, reason: "Account equity unavailable" };
  if (dailyLossBreached(rules, acct.equity, acct.dayStartEquity))
    return { ok: false, reason: `Daily loss limit (${rules.maxDailyLossPct}%) reached` };
  if (!opts.trades247 && !fxWeekOpen(now)) return { ok: false, reason: "Market closed for the weekend" };
  if (!opts.ignoreHours && !inSession(now, rules.sessionStartUtc, rules.sessionEndUtc))
    return { ok: false, reason: `Outside trading session ${rules.sessionStartUtc}–${rules.sessionEndUtc} UTC` };
  if (acct.openPositionsOnSymbol > 0) return { ok: false, reason: "Already in a position on this symbol" };
  if (acct.openPositions >= rules.maxOpenPositions)
    return { ok: false, reason: `Max open positions (${rules.maxOpenPositions}) reached` };
  // No cap on the number of trades: the bot takes every qualifying setup it
  // needs for the weekly goal. Risk is held by the daily loss limit, risk per
  // trade, open-position limits and one position per symbol.
  return { ok: true };
}

export interface SizingInput {
  equity: number;
  riskPerTradePct: number;
  stopDistance: number;
  /** Units of base asset per 1.00 lot. */
  contractSize: number;
  /**
   * Account-currency value of 1 unit of the instrument's quote currency
   * (1 for USD-quoted on a USD account; 1/USDJPY for GBPJPY on a USD account).
   */
  quoteToAccount?: number;
  maxLotsPerOrder: number;
  /** Broker's minimum lot and lot step (0.01 for most FX). */
  minLot?: number;
  lotStep?: number;
  /**
   * Small accounts (owner, Dec 16): when the risk budget buys less than the broker's minimum
   * lot, take the minimum lot anyway if its loss at the stop is at most this share of equity
   * (e.g. 0.06 = 6%). Off when absent.
   */
  minLotMaxRiskOfEquity?: number;
}

export type Sizing =
  | { ok: true; lots: number; riskAmount: number; note?: string }
  | { ok: false; reason: string };

/**
 * lots = (equity × risk%) / (stopDistance × contractSize), rounded DOWN to the
 * lot step and capped at maxLotsPerOrder. If even the minimum lot would risk
 * more than allowed, the trade is skipped rather than oversized.
 * P&L in the quote currency is converted with quoteToAccount (default 1).
 */
export function sizePosition(i: SizingInput): Sizing {
  const minLot = i.minLot ?? 0.01;
  const step = i.lotStep ?? 0.01;
  if (!(i.stopDistance > 0)) return { ok: false, reason: "Stop distance must be positive" };
  if (!(i.contractSize > 0)) return { ok: false, reason: "Contract size must be positive" };
  const fx = i.quoteToAccount ?? 1;
  if (!(fx > 0)) return { ok: false, reason: "Currency conversion rate unavailable" };
  const riskBudget = i.equity * (i.riskPerTradePct / 100);
  const lossPerLot = i.stopDistance * i.contractSize * fx;
  const raw = riskBudget / lossPerLot;
  // Small epsilon so 0.3 / 0.01 floating error doesn't drop a whole step.
  let lots = Math.floor(raw / step + 1e-9) * step;
  lots = Math.min(lots, i.maxLotsPerOrder);
  lots = Math.round(lots / step) * step;
  lots = Number(lots.toFixed(decimals(step)));
  if (lots < minLot) {
    const minRisk = minLot * lossPerLot;
    if (i.minLotMaxRiskOfEquity && i.equity > 0 && minRisk <= i.equity * i.minLotMaxRiskOfEquity) {
      return { ok: true, lots: minLot, riskAmount: minRisk, note: `minimum ${minLot} lot: risks ${minRisk.toFixed(2)} (${((minRisk / i.equity) * 100).toFixed(1)}% of cash), over the ${riskBudget.toFixed(2)} budget, taken on a small account` };
    }
    return {
      ok: false,
      reason: `Minimum ${minLot} lot would risk ${(minLot * lossPerLot).toFixed(2)}, over the ${riskBudget.toFixed(2)} budget`,
    };
  }
  return { ok: true, lots, riskAmount: lots * lossPerLot };
}

function decimals(step: number): number {
  const s = String(step);
  const dot = s.indexOf(".");
  return dot === -1 ? 0 : s.length - dot - 1;
}

/** Absolute stop and take-profit prices for an entry. */
export function bracketPrices(side: Side, entry: number, stopDistance: number, rewardRisk: number) {
  const tpDistance = stopDistance * rewardRisk;
  return side === "buy"
    ? { stopLoss: entry - stopDistance, takeProfit: entry + tpDistance }
    : { stopLoss: entry + stopDistance, takeProfit: entry - tpDistance };
}

/** UTC calendar date, used to roll the day's starting equity. */
export function utcDate(now: Date): string {
  return now.toISOString().slice(0, 10);
}

export interface RiskPreviewInput extends SizingInput {
  price: number;
  spread: number;
  rewardRisk: number;
}

export interface RiskPreview {
  ok: boolean;
  reason: string | null;
  lots: number;
  /** Account currency lost if the stop is hit (excluding spread/slippage). */
  riskAmount: number;
  /** Account currency gained if the target is hit. */
  targetAmount: number;
  /** Stop distance as % of price. */
  stopPct: number;
  /** Account currency per 1.00 price move for 1.00 lot. */
  valuePerPointPerLot: number;
  /** Account currency paid in spread on the suggested size. */
  spreadCost: number;
  /** Lots you'd need to hit the full risk % if the minimum lot isn't the binding constraint. */
  rawLots: number;
}

/** What one trade would look like at the given settings, using the live sizing code. */
export function riskPreview(i: RiskPreviewInput): RiskPreview {
  const fx = i.quoteToAccount ?? 1;
  const valuePerPointPerLot = i.contractSize * fx;
  const stopPct = i.price > 0 ? (i.stopDistance / i.price) * 100 : 0;
  const rawLots = valuePerPointPerLot > 0 && i.stopDistance > 0 ? (i.equity * (i.riskPerTradePct / 100)) / (i.stopDistance * valuePerPointPerLot) : 0;
  const s = sizePosition(i);
  if (!s.ok) {
    return { ok: false, reason: s.reason, lots: 0, riskAmount: 0, targetAmount: 0, stopPct, valuePerPointPerLot, spreadCost: 0, rawLots };
  }
  return {
    ok: true,
    reason: null,
    lots: s.lots,
    riskAmount: s.riskAmount,
    targetAmount: s.riskAmount * i.rewardRisk,
    stopPct,
    valuePerPointPerLot,
    spreadCost: i.spread * s.lots * valuePerPointPerLot,
    rawLots,
  };
}

export interface RiskSimInput extends SizingInput {
  price: number;
  atr: number;
  rewardRisk: number;
  /** Assumed win rate for the 20-trade example, 0–100. */
  winRatePct: number;
}

export interface RiskSimulation {
  ok: boolean;
  reason: string | null;
  price: number;
  atr: number;
  stopDistance: number;
  stopPct: number;
  targetDistance: number;
  targetPct: number;
  /** Stop as a multiple of the 1h ATR, so you can see if it's tight or wide. */
  stopInAtr: number;
  long: { entry: number; stop: number; target: number };
  short: { entry: number; stop: number; target: number };
  lots: number;
  riskAmount: number;
  rewardAmount: number;
  riskPctOfEquity: number;
  rewardPctOfEquity: number;
  /** Money per 1.00 price move at this size. */
  moneyPerPoint: number;
  /** Money for one typical hourly move (1 ATR) at this size. */
  moneyPerAtr: number;
  /** Win rate needed to break even at this reward:risk. */
  breakevenWinRatePct: number;
  /** 20 trades at the assumed win rate, fixed size each trade. */
  example: { trades: number; wins: number; losses: number; net: number; netPct: number; endEquity: number };
  /** Five losses in a row at this size. */
  fiveLossStreak: { amount: number; pct: number };
}

/** What a trade at these settings would move, lose and win. Pure; uses the live sizing code. */
export function riskSimulation(i: RiskSimInput): RiskSimulation {
  const targetDistance = i.stopDistance * i.rewardRisk;
  const s = sizePosition(i);
  const fx = i.quoteToAccount ?? 1;
  const lots = s.ok ? s.lots : 0;
  const riskAmount = s.ok ? s.riskAmount : 0;
  const rewardAmount = riskAmount * i.rewardRisk;
  const moneyPerPoint = lots * i.contractSize * fx;
  const trades = 20;
  const wins = Math.round((trades * i.winRatePct) / 100);
  const losses = trades - wins;
  const net = wins * rewardAmount - losses * riskAmount;
  return {
    ok: s.ok,
    reason: s.ok ? null : s.reason,
    price: i.price,
    atr: i.atr,
    stopDistance: i.stopDistance,
    stopPct: (i.stopDistance / i.price) * 100,
    targetDistance,
    targetPct: (targetDistance / i.price) * 100,
    stopInAtr: i.atr > 0 ? i.stopDistance / i.atr : 0,
    long: { entry: i.price, stop: i.price - i.stopDistance, target: i.price + targetDistance },
    short: { entry: i.price, stop: i.price + i.stopDistance, target: i.price - targetDistance },
    lots,
    riskAmount,
    rewardAmount,
    riskPctOfEquity: (riskAmount / i.equity) * 100,
    rewardPctOfEquity: (rewardAmount / i.equity) * 100,
    moneyPerPoint,
    moneyPerAtr: moneyPerPoint * i.atr,
    breakevenWinRatePct: 100 / (1 + i.rewardRisk),
    example: { trades, wins, losses, net, netPct: (net / i.equity) * 100, endEquity: i.equity + net },
    fiveLossStreak: { amount: 5 * riskAmount, pct: ((5 * riskAmount) / i.equity) * 100 },
  };
}
