// Options math from the premium seller's side (Dec 2026, "How to Trade Options to
// Make Consistent Income", @MikeTheTrader, pages 1–2 of 8). The lab buys options, so
// every rule is turned around to keep the buyer from being the seller's income:
//
//   1. An option is insurance. Before entering, write down what you pay, what you
//      can win and the most you can lose: a long option's max loss is its debit.
//   2. Know your breakeven: long call = strike + debit, long put = strike − debit
//      (a short put's is strike − credit). P/L at expiry:
//        seller = credit − max(0, K − S_T)   buyer = max(0, K − S_T) − debit   (puts)
//   3. The seller's edge is the volatility risk premium: VRP = implied − realized
//      volatility (S&P 500, 1990–2018: VIX 19.3% vs realized 15.1%, 4.2 points;
//      Bondarenko for Cboe, 2019). It's the buyer's cost. When an option's IV runs
//      far above what the stock actually moves, the buyer overpays: skip it.
//   4. Delta is only a rough probability. The exact model odds of finishing in the
//      money are N(d2) for a call and N(−d2) for a put; the odds of a profit are the
//      odds of finishing past the breakeven, lower still for a buyer.
// Pure.

export const OPTIONS_RULES = {
  /** IV − realized volatility (in vol points, 0.10 = 10) above which buying is overpaying… */
  maxVrp: 0.1,
  /** …and only when IV is also at least this multiple of realized (both must hold). */
  maxIvToRv: 1.3,
  /** Days of closes for realized volatility. */
  rvDays: 20,
} as const;

export function normCdf(x: number): number {
  // Abramowitz–Stegun 7.1.26 (error < 1.5e-7).
  const t = 1 / (1 + 0.3275911 * Math.abs(x) / Math.SQRT2);
  const y = 1 - (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-(x * x) / 2);
  return x >= 0 ? (1 + y) / 2 : (1 - y) / 2;
}

/** d2 for Black–Scholes with zero rates (the guide's illustrative setting). */
function d2(spot: number, strike: number, iv: number, years: number): number {
  return (Math.log(spot / strike) - 0.5 * iv * iv * years) / (iv * Math.sqrt(years));
}

/** Exact model odds of finishing in the money: N(d2) call, N(−d2) put. */
export function probItm(type: "call" | "put", spot: number, strike: number, iv: number, years: number): number {
  if (!(iv > 0) || !(years > 0)) return type === "call" ? (spot > strike ? 1 : 0) : spot < strike ? 1 : 0;
  const d = d2(spot, strike, iv, years);
  return type === "call" ? normCdf(d) : normCdf(-d);
}

/** Breakeven at expiry for a long option (a short option's is the same price). */
export function breakeven(type: "call" | "put", strike: number, premium: number): number {
  return type === "call" ? strike + premium : strike - premium;
}

/** Buyer's odds of a profit at expiry: finishing past the breakeven. The seller's is 1 minus this. */
export function buyerProbProfit(type: "call" | "put", spot: number, strike: number, premium: number, iv: number, years: number): number {
  return probItm(type, spot, breakeven(type, strike, premium), iv, years);
}

/** P/L at expiry per contract (100 shares). */
export function payoffAtExpiry(side: "buyer" | "seller", type: "call" | "put", strike: number, premium: number, spotAtExpiry: number): number {
  const intrinsic = type === "call" ? Math.max(0, spotAtExpiry - strike) : Math.max(0, strike - spotAtExpiry);
  return (side === "buyer" ? intrinsic - premium : premium - intrinsic) * 100;
}

/** Annualized realized volatility from closes (log returns), e.g. daily closes with periodsPerYear 252. */
export function realizedVol(closes: number[], periodsPerYear: number): number | null {
  if (closes.length < 3) return null;
  const r: number[] = [];
  for (let i = 1; i < closes.length; i++) if (closes[i - 1]! > 0 && closes[i]! > 0) r.push(Math.log(closes[i]! / closes[i - 1]!));
  if (r.length < 2) return null;
  const m = r.reduce((a, x) => a + x, 0) / r.length;
  const v = r.reduce((a, x) => a + (x - m) ** 2, 0) / (r.length - 1);
  return Math.sqrt(v * periodsPerYear);
}

export interface PremiumCheck {
  ok: boolean;
  /** IV − realized, vol points as a fraction (0.042 = 4.2 points). */
  vrp: number | null;
  reason: string;
}

/** The buyer's price check: skip when the option's IV is far above what the stock really moves. */
export function buyerPremiumCheck(iv: number | null | undefined, rv: number | null | undefined): PremiumCheck {
  if (!(iv && iv > 0) || !(rv && rv > 0)) return { ok: true, vrp: null, reason: "no IV / realized vol to compare" };
  const vrp = iv - rv;
  const pts = (x: number) => `${(x * 100).toFixed(1)}%`;
  if (vrp >= OPTIONS_RULES.maxVrp && iv >= OPTIONS_RULES.maxIvToRv * rv) {
    return { ok: false, vrp, reason: `premium too rich to buy: IV ${pts(iv)} vs ${pts(rv)} realized (${(vrp * 100).toFixed(1)} vol points paid to the seller)` };
  }
  return { ok: true, vrp, reason: `IV ${pts(iv)} vs ${pts(rv)} realized (${vrp >= 0 ? "+" : ""}${(vrp * 100).toFixed(1)} points)` };
}

/** What to write down before entering (rule 1): paid, breakeven, max loss, odds. */
export function entryTicket(o: { type: "call" | "put"; spot: number; strike: number; premium: number; iv: number | null; years: number; qty?: number }) {
  const qty = o.qty ?? 1;
  const be = breakeven(o.type, o.strike, o.premium);
  const iv = o.iv && o.iv > 0 ? o.iv : null;
  return {
    paid: Number((o.premium * 100 * qty).toFixed(2)),
    maxLoss: Number((o.premium * 100 * qty).toFixed(2)),
    breakeven: Number(be.toFixed(2)),
    pItm: iv ? Number(probItm(o.type, o.spot, o.strike, iv, o.years).toFixed(3)) : null,
    pProfit: iv ? Number(buyerProbProfit(o.type, o.spot, o.strike, o.premium, iv, o.years).toFixed(3)) : null,
    // Rule 8: the breakeven against the ±1σ move the market prices to expiry.
    expectedMove: iv ? Number((o.spot * iv * Math.sqrt(o.years)).toFixed(2)) : null,
    breakevenInsideMove: iv ? Math.abs(be - o.spot) <= o.spot * iv * Math.sqrt(o.years) : null,
  };
}

// ── Pages 3–6 ────────────────────────────────────────────────────────────────
//
//   5. Expected value beats win rate: EV = P(win)·avg win − P(loss)·avg loss;
//      break-even win rate = L / (W + L). An 80% win rate with $700 losses on $165
//      wins loses $8 a trade; cap losses at $500 and it makes $32. Judge a strategy
//      by EV per trade after costs.
//   6. Theta: an ATM option is worth ≈ 0.4·S·σ·√T, so decay speeds up toward
//      expiry, and so does gamma. Sellers open 30–45 days out and close or roll
//      before the last week; for a buyer the last week is the most expensive time held.
//   7. IV rank = (IV now − 52w low) / (52w high − low); IV percentile = share of the
//      past year's days with lower IV. Sellers prefer high IV (and find out why);
//      a buyer prefers it low.
//   8. Expected move = S·IV·√(DTE/365): ±1 standard deviation, ≈68% of outcomes
//      (real returns have fatter tails). Know where the strike sits against it.
//   9–12. Cash-secured put (cash = K·100), covered call / wheel, credit spreads
//      (max loss = (width − credit)·100, defined risk), iron condor (two spreads,
//      one side can lose). Prefer risk you can name in dollars.
//  13. Size by the maximum loss: contracts = account·risk% / max loss per contract.
//      A drawdown d needs d/(1−d) to recover (−50% needs +100%).
//  14. Kelly: f* = p − (1−p)/b, b = W/L. Treat full Kelly as a ceiling never
//      reached; bet a half or a quarter, and small when a small change in the
//      win-rate estimate flips the answer.

/** EV per trade (rule 5). */
export function expectedValue(pWin: number, avgWin: number, avgLoss: number): number {
  return pWin * avgWin - (1 - pWin) * avgLoss;
}

/** Win rate needed to break even (rule 5). */
export function breakEvenWinRate(avgWin: number, avgLoss: number): number {
  return avgLoss / (avgWin + avgLoss);
}

/** At-the-money option value ≈ 0.4·S·σ·√T (rule 6). */
export function atmValue(spot: number, iv: number, days: number): number {
  return 0.4 * spot * iv * Math.sqrt(days / 365);
}

/** IV rank, 0..1, from the past year's IV low and high (rule 7). */
export function ivRank(ivNow: number, low: number, high: number): number | null {
  return high > low ? Math.max(0, Math.min(1, (ivNow - low) / (high - low))) : null;
}

/** IV percentile, 0..1: share of past readings below today's (rule 7). */
export function ivPercentile(ivNow: number, history: number[]): number | null {
  return history.length ? history.filter((x) => x < ivNow).length / history.length : null;
}

/** ±1 standard deviation price move to expiry (rule 8). */
export function expectedMove(spot: number, iv: number, days: number): number {
  return spot * iv * Math.sqrt(days / 365);
}

/** Credit spread (rule 11): width and net credit per share. */
export function creditSpread(type: "put" | "call", shortStrike: number, longStrike: number, credit: number) {
  const width = Math.abs(shortStrike - longStrike);
  const maxLoss = (width - credit) * 100;
  return {
    credit: credit * 100,
    maxLoss,
    breakeven: type === "put" ? shortStrike - credit : shortStrike + credit,
    riskToReward: maxLoss / (credit * 100),
    breakEvenWinRate: breakEvenWinRate(credit * 100, maxLoss),
  };
}

/** Iron condor (rule 12): a put spread and a call spread; margin and max loss are one side's. */
export function ironCondor(put: { short: number; long: number; credit: number }, call: { short: number; long: number; credit: number }) {
  const credit = put.credit + call.credit;
  const width = Math.max(Math.abs(put.short - put.long), Math.abs(call.short - call.long));
  return { credit: credit * 100, maxLoss: (width - credit) * 100, breakevens: [put.short - credit, call.short + credit] as [number, number] };
}

/** Contracts to trade so one max loss is risk% of the account (rule 13). */
export function contractsFor(account: number, riskPct: number, maxLossPerContract: number): number {
  return maxLossPerContract > 0 ? Math.floor((account * riskPct) / 100 / maxLossPerContract) : 0;
}

/** Gain needed to recover a drawdown (rule 13): d / (1 − d). */
export function recoveryGain(drawdown: number): number {
  return drawdown >= 1 ? Infinity : drawdown / (1 - drawdown);
}

/** Kelly fraction f* = p − (1−p)/b, b = W/L (rule 14); never below 0. */
export function kellyFraction(p: number, win: number, loss: number): number {
  const b = win / loss;
  return Math.max(0, p - (1 - p) / b);
}

/** The bet to actually make (rule 14): a fraction of Kelly, and none when a 2-point worse estimate flips it to no bet. */
export function kellyBet(p: number, win: number, loss: number, fraction = 0.25): { f: number; full: number; fragile: boolean } {
  const full = kellyFraction(p, win, loss);
  const fragile = kellyFraction(p - 0.02, win, loss) <= 0;
  return { f: fragile ? 0 : full * fraction, full, fragile };
}

// ── Pages 7–8 ────────────────────────────────────────────────────────────────
//
//  15. Losing streaks are normal: at 80% wins, a 3-loss streak shows up in 47% of
//      100-trade runs, 5 in a row in 2.4%. Size so five losses in a row would hurt
//      without changing how you trade; count correlated positions as one.
//  16. Take profits early: past ~50% of the maximum, the remaining reward no longer
//      justifies the remaining risk (95/90 spread: 0.28 → 0.12 reward/risk).
//  17. Decide the exit before entering (e.g. a loss of 2× the credit); a roll is a
//      new trade and must pass the same tests.
//  18. Check earnings and ex-dividend dates first: IV rises into earnings and is
//      crushed after; American options can be assigned early.
//  19. Selling has negative skew: assume the crash comes; choose structures and
//      sizes that leave you able to keep trading after it.
//  20. A win rate measured on few trades is mostly noise: SE = √(p(1−p)/n), 95%
//      range p ± 1.96·SE (80% over 100 trades: 72%–88%). Until the range clears
//      the break-even win rate, size as if the edge might be zero.
//  21. The process: write the trade down; check IV rank and the expected move;
//      EV with an honest loss after costs; size by max loss at 1–5%, well below
//      full Kelly; check earnings / dividends / correlation; set the exits (≈50%
//      profit, a fixed loss, a date before the last week); log and update.

/** Chance of at least one run of `k` losses in a row over `n` independent trades (exact). */
export function streakProb(k: number, n: number, pLoss: number): number {
  // dp[j] = probability of being on a j-loss run without ever reaching k.
  let dp = new Array(k).fill(0);
  dp[0] = 1;
  for (let i = 0; i < n; i++) {
    const next = new Array(k).fill(0);
    const alive = dp.reduce((a, x) => a + x, 0);
    next[0] = alive * (1 - pLoss);
    for (let j = 0; j < k - 1; j++) next[j + 1] = dp[j] * pLoss;
    dp = next;
  }
  return 1 - dp.reduce((a, x) => a + x, 0);
}

/**
 * Remaining reward / remaining risk on a short spread (rule 16), in dollars: the
 * spread's current value is the reward still to collect, the width minus it the
 * risk still carried. 95/90 for $109: 109/391 = 0.28 at entry, 54.50/445.50 = 0.12 at 50%.
 */
export function remainingRatio(widthUsd: number, valueUsd: number): number {
  return valueUsd / (widthUsd - valueUsd);
}

/** Win rate's standard error and 95% range over n trades (rule 20). */
export function winRateRange(p: number, n: number): { se: number; low: number; high: number } {
  const se = n > 0 ? Math.sqrt((p * (1 - p)) / n) : 1;
  return { se, low: Math.max(0, p - 1.96 * se), high: Math.min(1, p + 1.96 * se) };
}

/** Has the measured edge cleared the break-even win rate at 95% (rule 20)? */
export function edgeIsProven(p: number, n: number, breakEven: number): boolean {
  return winRateRange(p, n).low > breakEven;
}
